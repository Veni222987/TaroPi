import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openPlanInExternalEditor, type PlanEditorOutcome } from "./editor.ts";
import type { AgentAssignment, PlanFile } from "./types.ts";

const OPEN_EDITOR_LABEL = "使用编辑器打开";
const EXECUTE_PLAN_LABEL = "开始实施";
const ADJUST_PLAN_LABEL = "补充内容";
const DEFER_PLAN_LABEL = "暂不决定";
const BASE_OPTIONS = [EXECUTE_PLAN_LABEL, ADJUST_PLAN_LABEL, DEFER_PLAN_LABEL];

export type PlanDecision = "execute" | "supplement" | "cancelled";

export interface PlanDecisionOptions {
	file?: PlanFile;
	agents?: AgentAssignment[];
	planText?: string;
	signal?: AbortSignal;
	getPlanText?: () => string;
	onPlanEdited?: (text: string) => void;
	openEditor?: (ctx: ExtensionContext, planText: string, signal?: AbortSignal) => Promise<PlanEditorOutcome>;
}

function decisionOptions(ctx: ExtensionContext): string[] {
	return ctx.mode === "tui" ? [OPEN_EDITOR_LABEL, ...BASE_OPTIONS] : BASE_OPTIONS;
}

function decisionTitle(file?: PlanFile, agents?: readonly AgentAssignment[]): string {
	return [
		"计划已生成，如何继续？",
		`计划文件: ${file?.path ?? "未保存"}`,
		...(agents?.length ? ["子会话分工（确认并压缩后派发）：", ...agents.map((agent) => `- ${agent.name}: ${agent.cwd}${agent.branch ? ` (${agent.branch})` : ""}`)] : []),
		"选择“使用编辑器打开”可查看或编辑计划；选择“补充内容”后返回主输入框；“暂不决定”保留计划并等待。",
	].join("\n");
}

function currentPlanText(options: PlanDecisionOptions): string {
	return options.getPlanText?.() ?? options.planText ?? "";
}

async function selectDecision(ctx: ExtensionContext, options: PlanDecisionOptions, signal: AbortSignal | undefined): Promise<string | undefined> {
	return ctx.ui.select(decisionTitle(options.file, options.agents), decisionOptions(ctx), { signal });
}

// showPlanDecision 使用原生选择框确认计划；TUI 可先用外部编辑器查看或修改，退出后重新确认，补充输入仍交还主输入框。
export async function showPlanDecision(ctx: ExtensionContext, options: PlanDecisionOptions = {}): Promise<PlanDecision> {
	if (!ctx.hasUI) throw new Error("当前模式没有确认 UI，不能批准实施；请在 TUI 或 RPC 会话中提交计划");
	const signal = options.signal;
	if (signal?.aborted) return "cancelled";
	const openEditor = options.openEditor ?? openPlanInExternalEditor;
	for (;;) {
		let choice: string | undefined;
		try {
			choice = await selectDecision(ctx, options, signal);
		} catch (error) {
			if (signal?.aborted && error instanceof Error && error.name === "AbortError") return "cancelled";
			throw error;
		}
		if (signal?.aborted) return "cancelled";
		if (choice !== OPEN_EDITOR_LABEL) {
			if (choice === EXECUTE_PLAN_LABEL) return "execute";
			if (choice === ADJUST_PLAN_LABEL) return "supplement";
			return "cancelled";
		}
		const outcome = await openEditor(ctx, currentPlanText(options), signal);
		if (signal?.aborted || outcome.status === "cancelled") return "cancelled";
		if (outcome.status === "failed") {
			ctx.ui.notify?.(`外部编辑器打开失败：${outcome.message}`, "warning");
			continue;
		}
		if (outcome.status === "updated") options.onPlanEdited?.(outcome.text);
	}
}
