import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { promisify } from "node:util";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { forkChildSession } from "./session.ts";
import { createPiRpc, type PiRpcOptions, type RpcExitInfo } from "./rpc.ts";
import type {
	AgentAssignment, AgentRun, AgentRunStatus, DispatchOptions, RpcExtensionUiRequest, RpcSessionEvent,
} from "./types.ts";

export const SUB_AGENT_RESULT_MESSAGE = "taropi-subagent-result";
const RESULT_TEXT_LIMIT = 50_000;
const HUD_REFRESH_MS = 1_000;
const execFileAsync = promisify(execFile);

export interface ChildRpcClient {
	readonly pid?: number;
	readonly isExited: boolean;
	start(): unknown;
	onEvent(listener: (record: RpcSessionEvent) => void): () => void;
	onExit(listener: (info: RpcExitInfo) => void): () => void;
	prompt(message: string): Promise<{ disposition: string }>;
	steer(message: string): Promise<{ disposition: string }>;
	abort(): Promise<void>;
	getMessages(): Promise<unknown[]>;
	getState?(): Promise<Record<string, unknown>>;
	respondExtensionUi(id: string, response: Record<string, unknown>): void;
	terminate(graceMs?: number): Promise<void>;
}

export interface SubAgentManagerDeps {
	forkSession?: typeof forkChildSession;
	createRpc?: (options: PiRpcOptions) => ChildRpcClient;
	ensureWorktree?: (assignment: AgentAssignment, parentCwd: string) => Promise<void>;
	now?: () => number;
	sessionDir?: string;
}

export type SubAgentManagerEvent =
	| { type: "state" }
	| { type: "session_event"; runId: string; record: RpcSessionEvent };

interface ManagedRun {
	run: AgentRun;
	assignment: AgentAssignment;
	parentCwd: string;
	planText: string;
	model?: string;
	client?: ChildRpcClient;
	finishing: boolean;
	terminating: boolean;
	suppressDelivery: boolean;
	resultDelivered: boolean;
	lastAssistantText: string;
	queuedDialogIds: Set<string>;
}

interface DialogTask {
	runId: string;
	request: RpcExtensionUiRequest;
}

interface PendingResult {
	parentSessionId: string;
	content: string;
	details: Record<string, unknown>;
}

const MANAGER_SLOT = Symbol.for("taropi-sub-agents-manager");

// ensureWorktree 在目录缺失且给出 branch 时用 git worktree 创建独立工作目录。
export async function ensureWorktree(assignment: AgentAssignment, parentCwd: string): Promise<void> {
	if (existsSync(assignment.cwd)) {
		if (!statSync(assignment.cwd).isDirectory()) throw new Error(`子会话工作目录不是目录：${assignment.cwd}`);
		return;
	}
	if (!assignment.branch) throw new Error(`工作目录不存在且未提供 branch：${assignment.cwd}`);
	const branchExists = await execFileAsync("git", ["-C", parentCwd, "rev-parse", "--verify", "--quiet", `refs/heads/${assignment.branch}`])
		.then(() => true, () => false);
	const args = branchExists
		? ["-C", parentCwd, "worktree", "add", assignment.cwd, assignment.branch]
		: ["-C", parentCwd, "worktree", "add", "-b", assignment.branch, assignment.cwd];
	try {
		await execFileAsync("git", args, { maxBuffer: 2 * 1024 * 1024 });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`创建 git worktree 失败：${message}`);
	}
}

// buildChildInitialPrompt 把压缩摘要继承、计划、子任务与分工边界写进子会话首条消息。
export function buildChildInitialPrompt(
	assignment: AgentAssignment,
	planText: string,
	assignments: readonly AgentAssignment[],
): string {
	const others = assignments.filter((item) => item.name !== assignment.name);
	return [
		`你是主会话派发的子会话「${assignment.name}」。`,
		`工作目录：${assignment.cwd}${assignment.branch ? `（分支 ${assignment.branch}）` : ""}`,
		"本次上下文继承自主会话压缩后的会话；不要再派发子会话，也不要改动其他子会话负责的范围。",
		"主会话不参与实现；你只验证自己的范围，整体回归由主会话完成。",
		others.length > 0 ? `其他子会话分工：${others.map((item) => `「${item.name}」${item.task}`).join("；")}` : "",
		"只修改你任务范围内的文件，不回滚、暂存或提交别人的改动，不跑全仓格式化。",
		"",
		"## 已确认计划",
		planText.trim() || "（计划正文为空，按下面的子任务执行）",
		"",
		"## 你的子任务",
		assignment.task,
		"",
		"独立完成上述子任务并运行必要验证；最终回复直接给出结果、修改范围、验证与遗留风险。",
	].filter(Boolean).join("\n");
}

// extractMessageText 从 AgentMessage 提取可读文本，用于最终结果和视图。
export function extractMessageText(message: unknown): string {
	if (typeof message === "string") return message;
	if (typeof message !== "object" || message === null) return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => {
		if (typeof part === "string") return part;
		if (typeof part !== "object" || part === null) return "";
		const item = part as { type?: unknown; text?: unknown };
		return item.type === "text" && typeof item.text === "string" ? item.text : "";
	}).filter(Boolean).join("\n");
}

export function extractLastAssistantText(messages: readonly unknown[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index] as { role?: unknown } | undefined;
		if (message?.role !== "assistant") continue;
		const text = extractMessageText(message);
		if (text.trim()) return text;
	}
	return "";
}

function buildResultContent(managed: ManagedRun): string {
	const label = statusText(managed.run.status);
	const lines = [
		`## 子会话「${managed.run.name}」${label}`,
		`工作目录：${managed.run.cwd}`,
		...(managed.run.error ? [`原因：${managed.run.error}`] : []),
	];
	const text = managed.run.finalText?.trim() || managed.lastAssistantText.trim();
	lines.push("", text ? `最终输出：\n${text.length > RESULT_TEXT_LIMIT ? `${text.slice(0, RESULT_TEXT_LIMIT)}\n…（输出已截断）` : text}` : "（无输出）");
	return lines.join("\n");
}

function statusText(status: AgentRunStatus): string {
	if (status === "running") return "运行中";
	if (status === "waiting") return "等待确认";
	if (status === "completed") return "已完成";
	if (status === "interrupted") return "已中止";
	return "失败";
}

function isActive(run: AgentRun): boolean {
	return run.status === "running" || run.status === "waiting";
}

export class SubAgentManager {
	private readonly deps: SubAgentManagerDeps;
	private readonly runs = new Map<string, ManagedRun>();
	private readonly listeners = new Set<(event: SubAgentManagerEvent) => void>();
	private readonly pendingResults: PendingResult[] = [];
	private readonly dialogQueue: DialogTask[] = [];
	private pi?: ExtensionAPI;
	private ctx?: ExtensionContext;
	private hudRender?: () => void;
	private hudTimer?: ReturnType<typeof setTimeout>;
	private hudActiveCount = 0;
	private dialogProcessing = false;
	private activeDialog?: DialogTask;
	private now: () => number;

	constructor(deps: SubAgentManagerDeps = {}) {
		this.deps = deps;
		this.now = deps.now ?? (() => Date.now());
	}

	attach(pi: ExtensionAPI, hudRender?: () => void): void {
		this.pi = pi;
		if (hudRender) this.hudRender = hudRender;
	}

	setHudRender(render: (() => void) | undefined): void {
		this.hudRender = render;
	}

	bindContext(ctx: ExtensionContext): void {
		this.ctx = ctx;
		this.flushPendingResults();
		void this.processDialogQueue();
	}

	unbindContext(): void {
		this.ctx = undefined;
	}

	subscribe(listener: (event: SubAgentManagerEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	getRun(runId: string): AgentRun | undefined {
		return this.runs.get(runId)?.run;
	}

	getRuns(): AgentRun[] {
		return [...this.runs.values()].map((managed) => managed.run);
	}

	getActiveRuns(parentSessionId?: string): AgentRun[] {
		return [...this.runs.values()]
			.map((managed) => managed.run)
			.filter((run) => isActive(run) && (!parentSessionId || run.parentSessionId === parentSessionId))
			.sort((left, right) => left.startedAt - right.startedAt);
	}

	hasTrackedRuns(): boolean {
		return this.runs.size > 0;
	}

	activeRuns(parentSessionId: string): AgentRun[] {
		return this.getActiveRuns(parentSessionId);
	}

	findRunBySessionFile(sessionFile: string | undefined): AgentRun | undefined {
		if (!sessionFile) return undefined;
		return this.getRuns().find((run) => run.sessionFile === sessionFile);
	}

	isActiveSessionFile(sessionFile: string | undefined): boolean {
		const run = this.findRunBySessionFile(sessionFile);
		return !!run && isActive(run);
	}

	sessionFilesForCurrent(): string[] {
		const parent = this.ctx?.sessionManager.getSessionId();
		return [...this.runs.values()]
			.filter((managed) => !parent || managed.run.parentSessionId === parent)
			.map((managed) => managed.run.sessionFile)
			.filter((file): file is string => Boolean(file));
	}

	hasPendingDialog(): boolean {
		return this.dialogProcessing || this.dialogQueue.length > 0;
	}

	async dispatch(options: DispatchOptions): Promise<AgentRun[]> {
		const created = options.assignments.map((assignment) => this.createRun(assignment, options));
		// 顺序准备目录与原生 fork，避免多个 worktree 同时写 git 锁；全部 fork 完成后再启动进程。
		for (const managed of created) await this.prepareManaged(managed, options);
		for (const managed of created) {
			if (!managed.terminating) this.launchManaged(managed, options);
		}
		this.stateChanged(true);
		return created.map((managed) => managed.run);
	}

	async sendInput(runId: string, text: string): Promise<void> {
		const managed = this.runs.get(runId);
		if (!managed) throw new Error("子会话不存在");
		const trimmed = text.trim();
		if (!trimmed) return;
		if (isActive(managed.run) && managed.client && !managed.client.isExited) {
			try {
				await managed.client.steer(trimmed);
			} catch {
				await managed.client.prompt(trimmed);
			}
			return;
		}
		await this.resumeManaged(managed, trimmed);
	}

	async abortRun(runId: string): Promise<void> {
		const managed = this.runs.get(runId);
		if (!managed) return;
		if (isActive(managed.run) && managed.client && !managed.client.isExited) {
			try { await managed.client.abort(); } catch { /* 子进程可能已退出。 */ }
		}
	}

	async stopForSession(parentSessionId: string): Promise<void> {
		const targets = [...this.runs.values()].filter((managed) => managed.run.parentSessionId === parentSessionId && isActive(managed.run));
		await Promise.all(targets.map((managed) => this.finishRun(managed, "interrupted", "已由用户停止", false)));
	}

	async shutdown(): Promise<void> {
		const targets = [...this.runs.values()].filter((managed) => isActive(managed.run));
		await Promise.all(targets.map((managed) => this.finishRun(managed, "interrupted", "Pi 退出时中断", false)));
		this.pendingResults.length = 0;
		this.dialogQueue.length = 0;
		this.activeDialog = undefined;
		this.stateChanged(true);
	}

	async getMessages(runId: string): Promise<unknown[]> {
		const managed = this.runs.get(runId);
		if (!managed) return [];
		if (managed.client && !managed.client.isExited) {
			try { return await managed.client.getMessages(); } catch { /* 回退到会话文件。 */ }
		}
		if (!managed.run.sessionFile || !existsSync(managed.run.sessionFile)) return [];
		try {
			return SessionManager.open(managed.run.sessionFile).buildSessionContext().messages as unknown[];
		} catch {
			return [];
		}
	}

	// getThinkingLevel 读取子会话思考等级：运行中走 RPC，结束后读会话文件，失败回退 off。
	async getThinkingLevel(runId: string): Promise<string> {
		const managed = this.runs.get(runId);
		if (!managed) return "off";
		if (managed.client && !managed.client.isExited && typeof managed.client.getState === "function") {
			try {
				const state = await managed.client.getState();
				if (typeof state.thinkingLevel === "string" && state.thinkingLevel) return state.thinkingLevel;
			} catch {
				/* 回退到会话文件。 */
			}
		}
		if (managed.run.sessionFile && existsSync(managed.run.sessionFile)) {
			try {
				const context = SessionManager.open(managed.run.sessionFile).buildSessionContext();
				if (typeof context.thinkingLevel === "string" && context.thinkingLevel) return context.thinkingLevel;
			} catch {
				/* 使用 off。 */
			}
		}
		return "off";
	}

	private createRun(assignment: AgentAssignment, options: DispatchOptions): ManagedRun {
		const id = `sub-${randomUUID().slice(0, 8)}`;
		const run: AgentRun = {
			id, name: assignment.name, cwd: assignment.cwd, task: assignment.task, branch: assignment.branch,
			parentSessionId: options.parentSessionId, parentSessionFile: options.parentSessionFile,
			status: "running", startedAt: this.now(),
		};
		const managed: ManagedRun = {
			run, assignment, parentCwd: options.parentCwd, planText: options.planText, model: options.model,
			finishing: false, terminating: false, suppressDelivery: false, resultDelivered: false,
			lastAssistantText: "", queuedDialogIds: new Set(),
		};
		this.runs.set(id, managed);
		return managed;
	}

	private async prepareManaged(managed: ManagedRun, options: DispatchOptions): Promise<void> {
		try {
			await (this.deps.ensureWorktree ?? ensureWorktree)(managed.assignment, managed.parentCwd);
			const child = (this.deps.forkSession ?? forkChildSession)(options.parentSessionFile, managed.assignment, { sessionDir: this.deps.sessionDir });
			managed.run.sessionFile = child.sessionFile;
		} catch (error) {
			// 启动前失败不回传结果消息，由 plan 实施规则里的派发失败清单告知主会话。
			managed.terminating = true;
			managed.run.status = "failed";
			managed.run.endedAt = this.now();
			managed.run.error = error instanceof Error ? error.message : String(error);
		}
	}

	private launchManaged(managed: ManagedRun, options: DispatchOptions): void {
		const client = this.createClient(managed);
		managed.client = client;
		this.wireClient(managed, client);
		client.start();
		managed.run.pid = client.pid;
		const prompt = buildChildInitialPrompt(managed.assignment, options.planText, options.assignments);
		void client.prompt(prompt).catch((error: unknown) => {
			if (managed.client !== client) return;
			void this.finishRun(managed, "failed", error instanceof Error ? error.message : String(error));
		});
	}

	private createClient(managed: ManagedRun): ChildRpcClient {
		const options: PiRpcOptions = {
			sessionFile: managed.run.sessionFile!,
			cwd: managed.run.cwd,
			model: managed.model,
		};
		return (this.deps.createRpc ?? createPiRpc)(options);
	}

	private wireClient(managed: ManagedRun, client: ChildRpcClient): void {
		client.onEvent((record) => {
			if (managed.client !== client) return;
			this.handleSessionEvent(managed, record);
		});
		client.onExit((info) => {
			if (managed.client !== client || managed.terminating) return;
			const reason = info.error || info.stderr || `子进程退出（${info.code ?? info.signal ?? "未知"}）`;
			void this.finishRun(managed, "failed", reason);
		});
	}

	private async resumeManaged(managed: ManagedRun, text: string): Promise<void> {
		if (!managed.run.sessionFile || !existsSync(managed.run.sessionFile)) throw new Error("子会话文件不存在，无法继续");
		managed.run.status = "running";
		managed.run.startedAt = this.now();
		managed.run.endedAt = undefined;
		managed.run.error = undefined;
		managed.run.finalText = undefined;
		managed.run.currentTool = undefined;
		managed.finishing = false;
		managed.terminating = false;
		managed.resultDelivered = false;
		managed.suppressDelivery = false;
		managed.lastAssistantText = "";
		const client = this.createClient(managed);
		managed.client = client;
		this.wireClient(managed, client);
		client.start();
		managed.run.pid = client.pid;
		this.stateChanged();
		await client.prompt(text);
	}

	private handleSessionEvent(managed: ManagedRun, record: RpcSessionEvent): void {
		this.emit({ type: "session_event", runId: managed.run.id, record });
		if (record.type === "tool_execution_start") {
			managed.run.currentTool = typeof record.toolName === "string" ? record.toolName : "工具";
			this.stateChanged();
		} else if (record.type === "tool_execution_end") {
			if (managed.run.currentTool === record.toolName) managed.run.currentTool = undefined;
			this.stateChanged();
		} else if (record.type === "message_end") {
			const message = record.message as { role?: unknown } | undefined;
			if (message?.role === "assistant") {
				const text = extractMessageText(message);
				if (text.trim()) managed.lastAssistantText = text;
			}
		} else if (record.type === "agent_settled") {
			void this.handleSettled(managed, Boolean(record.aborted));
		} else if (record.type === "extension_ui_request") {
			void this.handleUiRequest(managed, record as unknown as RpcExtensionUiRequest);
		}
	}

	private async handleSettled(managed: ManagedRun, aborted: boolean): Promise<void> {
		if (managed.finishing || managed.terminating || managed.client === undefined) return;
		if (aborted) {
			await this.finishRun(managed, "interrupted", "已中止");
			return;
		}
		managed.finishing = true;
		const client = managed.client;
		let text = "";
		try { text = extractLastAssistantText(await client.getMessages()); } catch { /* 使用流式缓存。 */ }
		managed.finishing = false;
		if (managed.client !== client || managed.terminating) return;
		managed.run.finalText = managed.lastAssistantText || text;
		await this.finishRun(managed, "completed");
	}

	private async finishRun(managed: ManagedRun, status: AgentRunStatus, error?: string, deliver = true): Promise<void> {
		if (managed.terminating && managed.run.status === status) return;
		managed.terminating = true;
		managed.run.status = status;
		managed.run.endedAt = this.now();
		managed.run.currentTool = undefined;
		if (error !== undefined) managed.run.error = error;
		this.cancelDialogsFor(managed);
		const client = managed.client;
		this.stateChanged();
		if (!deliver) managed.suppressDelivery = true;
		if (deliver) this.deliverResult(managed);
		if (client) {
			try { await client.abort(); } catch { /* 进程可能已空闲或退出。 */ }
			await client.terminate();
			if (managed.client === client) managed.client = undefined;
			this.stateChanged();
		}
	}

	private deliverResult(managed: ManagedRun): void {
		if (managed.resultDelivered || managed.suppressDelivery) return;
		managed.resultDelivered = true;
		const content = buildResultContent(managed);
		const details = {
			runId: managed.run.id, name: managed.run.name, status: managed.run.status,
			cwd: managed.run.cwd, ...(managed.run.error ? { error: managed.run.error } : {}),
		};
		if (!this.sendResultNow(managed.run.parentSessionId, content, details)) {
			this.pendingResults.push({ parentSessionId: managed.run.parentSessionId, content, details });
		}
	}

	// sendResultNow 把子会话结果写入主会话；只有没有活跃子会话、也没有更多待发结果时才触发回归。
	private sendResultNow(parentSessionId: string, content: string, details: Record<string, unknown>, morePending?: boolean): boolean {
		const ctx = this.ctx;
		if (!this.pi || !ctx || ctx.sessionManager.getSessionId() !== parentSessionId) return false;
		const active = this.getActiveRuns(parentSessionId);
		const pending = morePending ?? this.pendingResults.some((item) => item.parentSessionId === parentSessionId);
		const trigger = active.length === 0 && !pending;
		const note = trigger
			? "全部子会话已结束，若仍在实施阶段，现在开始回归验证。"
			: active.length > 0
				? `仍在运行：${active.map((run) => `「${run.name}」`).join("、")}。等待全部结束后再回归验证。`
				: "还有子会话结果待回传，暂不开始回归验证。";
		try {
			const sent = this.pi.sendMessage(
				{ customType: SUB_AGENT_RESULT_MESSAGE, content: `${content}\n\n${note}`, display: true, details },
				trigger ? { deliverAs: "followUp", triggerTurn: true } : { triggerTurn: false },
			);
			void Promise.resolve(sent).catch(() => undefined);
			return true;
		} catch {
			return false;
		}
	}

	private flushPendingResults(): void {
		const parent = this.ctx?.sessionManager.getSessionId();
		if (!parent || !this.pi) return;
		for (let index = 0; index < this.pendingResults.length;) {
			const pending = this.pendingResults[index]!;
			if (pending.parentSessionId !== parent) { index++; continue; }
			const morePending = this.pendingResults.some((item, itemIndex) => itemIndex > index && item.parentSessionId === parent);
			if (!this.sendResultNow(parent, pending.content, pending.details, morePending)) return;
			this.pendingResults.splice(index, 1);
		}
	}

	private async handleUiRequest(managed: ManagedRun, request: RpcExtensionUiRequest): Promise<void> {
		if (request.method === "notify") {
			this.notifyCurrent(`[子会话 ${managed.run.name}] ${request.message ?? ""}`, request.notifyType ?? "info");
			return;
		}
		if (!["select", "confirm", "input", "editor"].includes(request.method)) return;
		managed.queuedDialogIds.add(request.id);
		if (managed.run.status === "running") managed.run.status = "waiting";
		this.dialogQueue.push({ runId: managed.run.id, request });
		this.stateChanged();
		await this.processDialogQueue();
	}

	private async processDialogQueue(): Promise<void> {
		if (this.dialogProcessing) return;
		this.dialogProcessing = true;
		try {
			while (this.dialogQueue.length > 0) {
				const task = this.dialogQueue[0]!;
				const managed = this.runs.get(task.runId);
				if (!managed || managed.terminating || !managed.client || managed.client.isExited) {
					this.dialogQueue.shift();
					managed?.queuedDialogIds.delete(task.request.id);
					continue;
				}
				const ctx = this.ctx;
				if (!ctx || !ctx.hasUI || ctx.mode === "print") break;
				this.dialogQueue.shift();
				this.activeDialog = task;
				this.stateChanged();
				let response: Record<string, unknown>;
				try {
					response = await this.askDialog(ctx, managed, task.request);
				} catch {
					response = { cancelled: true };
				}
				this.activeDialog = undefined;
				managed.queuedDialogIds.delete(task.request.id);
				if (managed.client && !managed.client.isExited) managed.client.respondExtensionUi(task.request.id, response);
				if (managed.run.status === "waiting" && managed.queuedDialogIds.size === 0) managed.run.status = "running";
				this.stateChanged();
			}
		} finally {
			this.dialogProcessing = false;
		}
	}

	private async askDialog(ctx: ExtensionContext, managed: ManagedRun, request: RpcExtensionUiRequest): Promise<Record<string, unknown>> {
		const title = `[子会话 ${managed.run.name}] ${request.title ?? "需要确认"}`;
		if (request.method === "select") {
			const value = await ctx.ui.select(title, Array.isArray(request.options) ? request.options : []);
			return value === undefined ? { cancelled: true } : { value };
		}
		if (request.method === "confirm") {
			const confirmed = await ctx.ui.confirm(title, request.message ?? "");
			return { confirmed };
		}
		if (request.method === "input") {
			const value = await ctx.ui.input(title, request.placeholder);
			return value === undefined ? { cancelled: true } : { value };
		}
		const value = await ctx.ui.editor(title, request.prefill);
		return value === undefined ? { cancelled: true } : { value };
	}

	private cancelDialogsFor(managed: ManagedRun): void {
		for (let index = this.dialogQueue.length - 1; index >= 0; index--) {
			const task = this.dialogQueue[index]!;
			if (task.runId !== managed.run.id) continue;
			this.dialogQueue.splice(index, 1);
			managed.queuedDialogIds.delete(task.request.id);
			if (managed.client && !managed.client.isExited) managed.client.respondExtensionUi(task.request.id, { cancelled: true });
		}
		for (const id of managed.queuedDialogIds) {
			if (managed.client && !managed.client.isExited) managed.client.respondExtensionUi(id, { cancelled: true });
		}
		managed.queuedDialogIds.clear();
		if (this.activeDialog?.runId === managed.run.id) this.activeDialog = undefined;
	}

	private notifyCurrent(message: string, type: "info" | "warning" | "error"): void {
		try { this.ctx?.ui.notify(message, type); } catch { /* 通知失败不影响运行。 */ }
	}

	private stateChanged(immediateHud = false): void {
		this.emit({ type: "state" });
		this.scheduleHud(immediateHud);
	}

	private emit(event: SubAgentManagerEvent): void {
		for (const listener of this.listeners) {
			try { listener(event); } catch { /* 单个监听器错误不影响其他消费者。 */ }
		}
	}

	private scheduleHud(immediate = false): void {
		const active = this.getActiveRuns().length;
		if (active === 0 || active !== this.hudActiveCount) immediate = true;
		this.hudActiveCount = active;
		if (!this.hudRender) return;
		if (immediate) {
			if (this.hudTimer) { clearTimeout(this.hudTimer); this.hudTimer = undefined; }
			this.hudRender();
			return;
		}
		if (this.hudTimer) return;
		this.hudTimer = setTimeout(() => {
			this.hudTimer = undefined;
			this.hudRender?.();
		}, HUD_REFRESH_MS);
		this.hudTimer.unref?.();
	}
}

// getSubAgentCoordinator 返回跨 /reload 保留的管理器单例；首次创建时使用默认依赖。
export function getSubAgentCoordinator(deps?: SubAgentManagerDeps): SubAgentManager {
	const existing = (globalThis as Record<symbol, SubAgentManager | undefined>)[MANAGER_SLOT];
	if (existing) return existing;
	const manager = new SubAgentManager(deps);
	(globalThis as Record<symbol, SubAgentManager | undefined>)[MANAGER_SLOT] = manager;
	return manager;
}
