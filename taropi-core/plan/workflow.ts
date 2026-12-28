import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";
import { sendCommandPrompt, type CommandPromptDetails } from "../command-prompt/index.ts";
import { renderAgentSection, stripAgentSection, validateAgentAssignments, withAgentSection } from "../sub-agents/assignments.ts";
import { canCompactForPlan, runPrePlanCompact } from "./compact.ts";
import { loadPlanConfig } from "./config.ts";
import { createPlanFile, findActivePlan, hasPlanSteps, publishPlanFile, renamePlanFile, savePlanFile } from "./file.ts";
import { phaseMessage } from "./prompts.ts";
import { switchPlanModel } from "./runtime.ts";
import { loadPlanSkillBlock, parsePlanInput } from "./skill.ts";
import { generatePlanTitle } from "./title.ts";
import { showPlanDecision, type PlanDecisionOptions } from "./tui.ts";
import type { AgentAssignment, PlanConfig, PlanRequest, PlanResult, PlanStatus, WorkflowState } from "./types.ts";

export const PLAN_PHASE_MESSAGE = "taropi-plan-phase";

export interface PlanSubAgentDispatchOptions {
	assignments: AgentAssignment[];
	parentSessionId: string;
	parentSessionFile?: string;
	parentCwd: string;
	planText: string;
	planFile?: string;
	model?: string;
}

export interface PlanSubAgentRunSummary {
	name: string;
	status: string;
	error?: string;
}

export interface PlanSubAgentCoordinator {
	dispatch(options: PlanSubAgentDispatchOptions): Promise<readonly PlanSubAgentRunSummary[]>;
	activeRuns(parentSessionId: string): readonly { name: string }[];
	stopForSession(parentSessionId: string): Promise<void>;
}
const LAUNCH_STATUS = "🧭 plan 已进入实施阶段";
const WAIT_TOOLS = new Set(["edit", "write"]);

// PlanWorkflow 管理会话检查点及一次性阶段启动，不接管每轮模型上下文。
export class PlanWorkflow {
	state: WorkflowState = idleState();
	config: PlanConfig = loadPlanConfig();
	private generation = 0;
	private autoLaunch = false;
	private launchCancelled = false;
	private launching = false;
	private entering: AbortController | undefined;
	private enteringCompacting = false;
	private enteringCompactCancelled = false;
	private warnedSkillUnavailable = false;
	private dispatchReport = "";

	constructor(private readonly pi: ExtensionAPI, private readonly render: () => void, private readonly subAgents?: PlanSubAgentCoordinator) {}

	// restore 从当前会话的 Markdown 恢复阶段，只提示而不发请求。
	restore(ctx: ExtensionContext): void {
		this.invalidate();
		this.config = loadPlanConfig();
		this.warnedSkillUnavailable = false;
		this.dispatchReport = "";
		const document = findActivePlan(ctx.cwd, ctx.sessionManager.getSessionId());
		this.state = document ? {
			phase: document.file.metadata.status === "implementing" ? "implementing" : "planning",
			task: document.file.metadata.task, skill: document.file.metadata.skill,
			planText: document.planText, planFile: document.file,
			adjustmentRounds: document.file.metadata.adjustmentRounds, pendingLaunch: document.file.metadata.pendingLaunch,
			agents: document.file.metadata.agents, agentsDispatched: document.file.metadata.agentsDispatched,
		} : idleState();
		if (document && Date.parse(ctx.sessionManager.getHeader()?.timestamp ?? "") > Date.parse(document.file.metadata.createdAt)) {
			this.state.pendingLaunch = false;
			const saved = savePlanFile(this.state, "exited", "会话已归档或重建，plan 自动终止");
			this.state = idleState();
			this.render();
			ctx.ui.notify(saved ? "会话已归档或重建，活动 plan 已终止" : "会话已重建，plan 保持 idle，但退出状态保存失败，请检查计划文件权限", saved ? "info" : "warning");
			return;
		}
		this.render();
		if (document) {
			ctx.ui.notify(`已恢复 plan：${this.state.phase === "planning" ? "计划中" : "实施中"}，输入任意内容继续`, "info");
			const activeAgents = this.subAgents?.activeRuns(ctx.sessionManager.getSessionId()) ?? [];
			if (this.state.phase === "implementing" && this.state.agents?.length && this.state.agentsDispatched && activeAgents.length === 0) {
				ctx.ui.notify("子会话已在上次运行中派发，不会自动重跑；输入任意内容后由主会话核对已有改动、补完并回归验证", "info");
			}
		}
	}

	// invalidate 使会话退出、切换或新输入前的异步回调失效，磁盘检查点不清空。
	invalidate(): void {
		this.generation++;
		this.entering?.abort();
		this.entering = undefined;
		this.enteringCompacting = false;
		this.enteringCompactCancelled = false;
		this.autoLaunch = false;
		this.launching = false;
		this.dispatchReport = "";
	}

	// enter 仅供用户 /plan 调用，标题生成与首次排他创建成功后才进入 planning。
	async enter(args: string, ctx: ExtensionCommandContext): Promise<void> {
		const input = parsePlanInput(args);
		if (input.kind === "empty") { ctx.ui.notify("用法: /plan [/skill:名称] 任务描述", "info"); return; }
		if (input.kind === "missing-task") { ctx.ui.notify(`用法: /plan /skill:${input.skillName} 任务描述`, "info"); return; }
		if (this.entering) { ctx.ui.notify("正在创建 plan，请等待或取消创建", "warning"); return; }
		if (this.state.phase !== "idle") { ctx.ui.notify("已有活动 plan，可输入补充继续或说“退出 plan”", "warning"); return; }
		const generation = this.generation;
		const controller = new AbortController();
		this.entering = controller;
		try {
			await ctx.waitForIdle();
			if (generation !== this.generation || controller.signal.aborted) return;
			this.config = loadPlanConfig();
			this.warnedSkillUnavailable = false;
			let task = input.task;
			let skill: string | undefined;
			let skillBlock: string | undefined;
			if (input.kind === "skill") {
				const loaded = loadPlanSkillBlock(this.pi, input.skillName);
				if ("block" in loaded) {
					skill = input.skillName;
					skillBlock = loaded.block;
				} else {
					ctx.ui.notify(`${loaded.message}，按普通 /plan 继续`, "warning");
					task = input.rawArgs;
				}
			}
			let title: string | undefined;
			if (this.shouldCompactForPlan(ctx)) {
				this.enteringCompacting = true;
				this.enteringCompactCancelled = false;
				let outcome: Awaited<ReturnType<typeof runPrePlanCompact>>;
				try {
					outcome = await runPrePlanCompact(ctx, task, controller.signal, () => this.enteringCompactCancelled);
				} finally {
					this.enteringCompacting = false;
				}
				if (generation !== this.generation || controller.signal.aborted) return;
				if (outcome.status === "cancelled") { ctx.ui.notify("计划创建已取消，仍为非 plan 状态", "info"); return; }
				if (outcome.status === "failed") {
					ctx.ui.notify(`前置压缩失败，未进入 plan：${outcome.message}`, "warning");
					return;
				}
				if (outcome.status === "compacted") {
					title = outcome.title;
					if (!title) ctx.ui.notify("压缩摘要未包含有效计划标题，回退独立标题概括", "warning");
				}
			}
			if (!title) {
				title = await generatePlanTitle(task, ctx, this.config.planning.model, controller.signal);
				if (generation !== this.generation || controller.signal.aborted) return;
				if (!title) { ctx.ui.notify("计划创建已取消，仍为非 plan 状态", "info"); return; }
			}
			const file = createPlanFile(ctx.cwd, ctx.sessionManager.getSessionId(), task, new Date(), title, skill);
			const published = publishPlanFile(file);
			if (published !== "created") {
				ctx.ui.notify(published === "exists" ? "同一分钟同名计划已存在，请更换任务名称或下一分钟重试"
					: "计划文件创建失败，未进入 plan；请检查目录权限及文件系统是否支持排他发布", "warning");
				return;
			}
			this.state = { ...idleState(), phase: "planning", task, skill, planFile: file };
			this.entering = undefined;
			this.render();
			await switchPlanModel(this.pi, ctx, this.config.planning.model);
			if (generation !== this.generation) return;
			this.sendPhase(phaseMessage(this.state, this.config, skillBlock), { input: `/plan ${args.trim()}` }, { triggerTurn: true });
		} catch (error) {
			if (generation === this.generation && !controller.signal.aborted) ctx.ui.notify(`计划创建未完成：${String(error)}`, "warning");
		} finally {
			if (this.entering === controller) {
				this.entering = undefined;
				this.enteringCompacting = false;
				this.enteringCompactCancelled = false;
			}
		}
	}

	// dispatch 执行模型请求的合法流转，确认必须来自 UI，终态保留历史 Markdown。
	async dispatch(request: PlanRequest, ctx: ExtensionContext, signal?: AbortSignal): Promise<PlanResult> {
		if (request.action === "status") return { text: this.statusMessage(ctx) };
		if (this.state.phase === "idle") throw new Error("只有用户执行 /plan 才能进入计划流程");
		if (signal?.aborted) return { text: "计划操作已取消，检查点保持不变；等待用户输入。", terminate: true };
		if (request.action === "submit") return this.submit(request.text ?? "", ctx, signal, request.agents);
		if (request.action === "complete" && (this.state.phase !== "implementing" || this.state.pendingLaunch)) {
			throw new Error("只有已启动的实施阶段可以完成");
		}
		if (request.action === "complete" && !request.text?.trim()) throw new Error("complete 需要结果、验证和风险摘要");
		if (request.action === "complete") {
			const active = this.subAgents?.activeRuns(ctx.sessionManager.getSessionId()) ?? [];
			if (active.length > 0) throw new Error(`仍有子会话运行中：${active.map((run) => `「${run.name}」`).join("、")}；等待完成核对或先退出 plan 停止全部子会话`);
		}
		if (request.action === "exit") await this.subAgents?.stopForSession(ctx.sessionManager.getSessionId());
		const status = request.action === "complete" ? "completed" : "exited";
		this.state.pendingLaunch = false;
		this.save(ctx, status, request.text);
		this.invalidate();
		this.state = idleState();
		this.render();
		return { text: [phaseMessage(this.state, this.config), request.text].filter(Boolean).join("\n\n") };
	}

	// blockReason 应用独立阶段工具策略；实施提示送达前继续使用计划阶段策略。等待子会话时额外禁止 edit/write。
	blockReason(toolName: string, sessionId?: string): string | undefined {
		const phase = this.state.pendingLaunch ? "planning" : this.state.phase;
		if (this.config[phase].blockedTools.includes(toolName)) {
			return phase === "planning" ? `计划阶段禁止 ${toolName}；其他工具和 shell 仅可读，禁止实际修改数据。`
				: `${phase} 阶段配置禁止 ${toolName}`;
		}
		if (phase !== "implementing" || !sessionId || !WAIT_TOOLS.has(toolName)) return undefined;
		const active = this.subAgents?.activeRuns(sessionId) ?? [];
		if (active.length === 0) return undefined;
		return `子会话仍在运行：${active.map((run) => `「${run.name}」`).join("、")}；等待全部完成后再修改文件。`;
	}

	// settled 在确认后的正常收尾处触发压缩，回调启动实施；不返回边界续跑指令。
	settled(ctx: ExtensionContext, aborted: boolean): void {
		if (!this.autoLaunch || !this.state.pendingLaunch) return;
		this.autoLaunch = false;
		if (aborted) return;
		this.launching = true;
		this.launchCancelled = false;
		const generation = this.generation;
		const ready = (): void => {
			void this.launch(ctx, generation).catch((error: unknown) => {
				if (generation !== this.generation) return;
				this.launching = false;
				ctx.ui.notify(`实施尚未启动，输入任意内容重试：${String(error)}`, "warning");
			});
		};
		ctx.compact({
			onComplete: ready,
			onError: (error) => {
				if (generation !== this.generation) return;
				if (this.launchCancelled) { this.launching = false; return; }
				ctx.ui.notify(`计划上下文压缩失败，将直接开始实施：${error.message}`, "warning");
				ready();
			},
		});
	}

	// compactFailed 记录用户取消压缩，避免取消后仍自动执行或进入计划。
	compactFailed(aborted: boolean): void {
		if (!aborted) return;
		if (this.launching) this.launchCancelled = true;
		if (this.enteringCompacting) this.enteringCompactCancelled = true;
	}

	// input 仅在待启动检查点补发一次实施提示；普通输入不改写或追加规则。
	async input(event: InputEvent, ctx: ExtensionContext): Promise<InputEventResult | undefined> {
		if (this.entering && event.source !== "extension") {
			const wasCompacting = this.enteringCompacting;
			this.invalidate();
			if (wasCompacting) ctx.abort();
		}
		if (!this.state.pendingLaunch) return undefined;
		if (event.source === "extension") return undefined;
		// 新输入接管恢复，旧压缩或切换回调不得再次发送实施提示。
		this.invalidate();
		const generation = this.generation;
		await switchPlanModel(this.pi, ctx, this.config.implementing.model);
		if (generation !== this.generation) return { action: "handled" };
		await this.dispatchAgents(ctx, generation);
		if (generation !== this.generation) return { action: "handled" };
		this.state.pendingLaunch = false;
		this.save(ctx);
		// 只追加规则，不另开一轮；当前这条用户输入保持原文并接着发送。等待期限制由 blockReason 生效。
		this.sendPhase(this.activePhaseMessage(ctx), { status: this.launchStatus(ctx) }, { triggerTurn: false });
		this.dispatchReport = "";
		return undefined;
	}

	private async submit(text: string, ctx: ExtensionContext, signal?: AbortSignal, agents?: AgentAssignment[]): Promise<PlanResult> {
		if (this.state.phase !== "planning") throw new Error("只有计划阶段可以 submit");
		if (!hasPlanSteps(text)) throw new Error("submit 需要包含编号步骤的完整计划");
		const assignments = validateAgentAssignments(agents, ctx.cwd);
		this.state.agents = assignments.length ? assignments : undefined;
		this.state.agentsDispatched = assignments.length ? false : undefined;
		this.persistPlanText(ctx, withAgentSection(text, assignments, ctx.cwd));
		const generation = this.generation;
		const decisionOptions: PlanDecisionOptions = {
			file: this.state.planFile,
			agents: this.state.agents,
			planText: this.state.planText,
			signal,
			getPlanText: () => this.state.planText,
			onPlanEdited: (edited) => this.applyEditedPlan(ctx, edited, generation),
		};
		const decision = await showPlanDecision(ctx, decisionOptions);
		const fileMessage = `计划文件：${this.state.planFile?.path ?? "未保存"}`;
		if (generation !== this.generation) return { text: "确认已失效，原检查点保持不变；不处理旧会话决策。", terminate: true };
		if (!signal?.aborted && decision === "execute") {
			this.state.phase = "implementing";
			this.state.pendingLaunch = true;
			this.autoLaunch = true;
			this.save(ctx);
			return { text: `用户已确认。等待本轮结束后压缩上下文、切换实施模型并下发实施规则；不要提前写入。\n${fileMessage}`, terminate: true };
		}
		const supplement = !signal?.aborted && decision === "supplement";
		if (supplement) {
			this.state.adjustmentRounds++;
			this.save(ctx);
		}
		const message = supplement ? "仍在计划中，请在主输入框补充内容，发送后继续修订计划。"
			: "确认已取消，仍在计划中；等待用户输入继续，只有明确要求退出才结束 plan。";
		ctx.ui.notify(message, "info");
		// terminate 仅在整批结果都同意时生效；中断运行还会阻止排队续跑，并由 TUI 恢复排队草稿。
		ctx.abort();
		return { text: `${message}\n${fileMessage}`, terminate: true };
	}

	private async launch(ctx: ExtensionContext, generation: number): Promise<void> {
		if (generation !== this.generation || !this.state.pendingLaunch || this.launchCancelled) return;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) { this.launching = false; return; }
		await switchPlanModel(this.pi, ctx, this.config.implementing.model);
		if (generation !== this.generation || !this.state.pendingLaunch || this.launchCancelled) return;
		await this.dispatchAgents(ctx, generation);
		if (generation !== this.generation || !this.state.pendingLaunch || this.launchCancelled) return;
		this.state.pendingLaunch = false;
		this.save(ctx);
		const waiting = this.waitingAgents(ctx);
		// 有子会话在跑时只追加规则，等最后一个结果再唤醒主会话；没有可等待的子会话则立即实施。
		this.sendPhase(this.activePhaseMessage(ctx), { status: this.launchStatus(ctx) }, waiting.length > 0
			? { triggerTurn: false }
			: { deliverAs: "followUp", triggerTurn: true });
		this.dispatchReport = "";
	}

	// dispatchAgents 在切换实施模型后、下发实施规则前一次性派发子会话，并先落盘防重复。
	private async dispatchAgents(ctx: ExtensionContext, generation: number): Promise<void> {
		const agents = this.state.agents;
		if (!agents?.length || this.state.agentsDispatched) return;
		this.state.agentsDispatched = true;
		this.save(ctx);
		if (!this.subAgents) {
			this.dispatchReport = "子会话管理器未启用，未派发子会话";
			return;
		}
		try {
			const runs = await this.subAgents.dispatch({
				assignments: agents, parentSessionId: ctx.sessionManager.getSessionId(),
				parentSessionFile: ctx.sessionManager.getSessionFile(), parentCwd: ctx.cwd,
				planText: this.state.planText, planFile: this.state.planFile?.path,
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			});
			if (generation !== this.generation) return;
			const failed = runs.filter((run) => run.status === "failed");
			const lines: string[] = [];
			if (runs.length > 0) lines.push(`子会话派发结果：${runs.map((run) => `「${run.name}」${statusLabel(run.status)}`).join("、")}`);
			if (failed.length > 0) {
				lines.push(`派发失败：${failed.map((run) => `「${run.name}」${run.error ?? "未知原因"}`).join("；")}`);
				for (const run of failed) ctx.ui.notify(`子会话「${run.name}」派发失败：${run.error ?? "未知原因"}`, "warning");
			}
			this.dispatchReport = lines.join("\n");
		} catch (error) {
			if (generation !== this.generation) return;
			this.dispatchReport = `子会话派发失败：${error instanceof Error ? error.message : String(error)}`;
			ctx.ui.notify(this.dispatchReport, "warning");
		}
	}

	private waitingAgents(ctx: ExtensionContext): readonly { name: string }[] {
		return this.subAgents?.activeRuns(ctx.sessionManager.getSessionId()) ?? [];
	}

	private launchStatus(ctx: ExtensionContext): string {
		const waiting = this.waitingAgents(ctx);
		return waiting.length > 0 ? `${LAUNCH_STATUS}，等待 ${waiting.length} 个子会话完成后回归验证` : LAUNCH_STATUS;
	}

	// statusMessage 在实施阶段附上子会话进度，便于压缩或恢复后判断能否验证。
	private statusMessage(ctx: ExtensionContext): string {
		const base = this.activePhaseMessage(ctx);
		if (this.state.phase !== "implementing" || !this.state.agents?.length) return base;
		const active = this.waitingAgents(ctx);
		if (active.length > 0) return `${base}\n\n仍在运行的子会话：${active.map((run) => `「${run.name}」`).join("、")}。等待全部结束后再回归验证。`;
		return `${base}\n\n当前没有运行中的子会话，可以回归验证或接手未完成部分。`;
	}

	private activePhaseMessage(ctx: ExtensionContext): string {
		const { phase, skill } = this.state;
		let content: string;
		if (phase !== "idle" && skill) {
			const loaded = loadPlanSkillBlock(this.pi, skill);
			if ("block" in loaded) content = phaseMessage(this.state, this.config, loaded.block);
			else {
				if (!this.warnedSkillUnavailable) {
					this.warnedSkillUnavailable = true;
					ctx.ui.notify(`${loaded.message}，继续当前 plan`, "warning");
				}
				content = phaseMessage(this.state, this.config);
			}
		} else content = phaseMessage(this.state, this.config);
		return this.dispatchReport ? `${content}\n\n${this.dispatchReport}` : content;
	}

	private shouldCompactForPlan(ctx: ExtensionCommandContext): boolean {
		try {
			const branch = typeof ctx.sessionManager.getBranch === "function" ? ctx.sessionManager.getBranch() : [];
			const settings = typeof this.pi.getSettings === "function" ? this.pi.getSettings() : undefined;
			return canCompactForPlan(branch, settings, ctx.model);
		} catch {
			return false;
		}
	}

	// sendPhase 把阶段规则写成模型可见消息，界面由渲染器只显示原始输入或一行状态。
	private sendPhase(content: string, details: CommandPromptDetails, options: { deliverAs?: "steer" | "followUp"; triggerTurn: boolean }): void {
		sendCommandPrompt(this.pi, PLAN_PHASE_MESSAGE, content, details, options);
	}

	// persistPlanText 原子保存计划正文，保存成功后再按标题同步文件名。
	private persistPlanText(ctx: ExtensionContext, text: string): boolean {
		this.state.planText = text.trim();
		const saved = this.save(ctx);
		if (!saved || !this.state.planFile) return saved;
		const renamed = renamePlanFile(ctx.cwd, this.state.planFile, this.state.planText);
		if (renamed === "exists" || renamed === "failed") ctx.ui.notify(renamed === "exists"
			? "计划标题对应的同分钟文件已存在，保留原文件名，不覆盖目标"
			: "计划文件改名失败，保留原路径；请检查权限、文件系统能力及是否存在残留副本", "warning");
		return saved;
	}

	// applyEditedPlan 只接受仍属于当前会话、且含编号步骤的外部编辑结果，不增加调整轮数。
	private applyEditedPlan(ctx: ExtensionContext, text: string, generation: number): void {
		if (generation !== this.generation || this.state.phase !== "planning") return;
		const edited = text.trim();
		if (!edited || !hasPlanSteps(edited)) {
			ctx.ui.notify("编辑后的计划缺少编号步骤，已保留原计划", "warning");
			return;
		}
		const base = stripAgentSection(edited);
		const canonical = withAgentSection(base, this.state.agents ?? [], ctx.cwd);
		if (this.state.agents?.length) {
			const expected = renderAgentSection(this.state.agents, ctx.cwd).trim();
			if (edited.includes("### 子会话分工") && !edited.includes(expected)) {
				ctx.ui.notify("子会话分工由提交的 agents 参数决定，编辑器中的分工改动已忽略", "warning");
			}
		}
		this.persistPlanText(ctx, canonical);
		ctx.ui.notify("计划内容已更新", "info");
	}

	private save(ctx: ExtensionContext, status: PlanStatus = this.state.phase === "implementing" ? "implementing" : "planning", result?: string): boolean {
		const saved = savePlanFile(this.state, status, result);
		if (!saved) ctx.ui.notify("计划文件未能持久化，内存状态仍可用；重启可能恢复旧检查点", "warning");
		this.render();
		return saved;
	}
}

function statusLabel(status: string): string {
	if (status === "running") return "运行中";
	if (status === "waiting") return "等待确认";
	if (status === "completed") return "已完成";
	if (status === "interrupted") return "已中止";
	return "失败";
}

function idleState(): WorkflowState {
	return { phase: "idle", task: "", planText: "", adjustmentRounds: 0, pendingLaunch: false };
}
