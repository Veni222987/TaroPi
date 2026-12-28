import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHudClient } from "taropi-hud/api";
import { registerCommandPromptRenderer } from "../command-prompt/index.ts";
import { completePlanSkillArguments } from "./skill.ts";
import { registerPlanTool } from "./tool.ts";
import { PLAN_PHASE_MESSAGE, PlanWorkflow, type PlanSubAgentCoordinator } from "./workflow.ts";

// registerPlan 注册唯一入口 /plan、固定流转工具及会话恢复，不改写历史或工具声明。
export default function registerPlan(pi: ExtensionAPI, subAgents?: PlanSubAgentCoordinator): void {
	registerCommandPromptRenderer(pi, PLAN_PHASE_MESSAGE);
	const hud = createHudClient(pi);
	const workflow = new PlanWorkflow(pi, () => hud.render(), subAgents);
	hud.register({
		key: "plan-workflow",
		refresh: () => undefined,
		render(_panel, theme) {
			const state = workflow.state;
			if (state.phase === "idle") return [];
			const label = state.phase === "planning" ? "计划中" : "实施中";
			return [`${theme.c("🧭 plan", theme.YELLOW)} ${theme.c(label, theme.FG)} ${theme.dim(`调整 ${state.adjustmentRounds} 轮${state.pendingLaunch ? " · 待启动" : ""}`)}`];
		},
	});
	registerPlanTool(pi, workflow);
	pi.registerCommand("plan", {
		description: "进入会话级计划流程：/plan [/skill:名称] 任务描述",
		getArgumentCompletions: (prefix) => completePlanSkillArguments(pi, prefix),
		handler: (args, ctx) => workflow.enter(args, ctx),
	});
	pi.on("tool_call", (event, ctx) => {
		const reason = workflow.blockReason(event.toolName, ctx.sessionManager.getSessionId());
		if (reason) return { block: true, reason };
	});
	pi.on("input", (event, ctx) => workflow.input(event, ctx));
	pi.on("agent_settled", (event, ctx) => workflow.settled(ctx, event.aborted));
	pi.on("session_compact_failed", (event) => workflow.compactFailed(event.aborted));
	pi.on("session_start", (_event, ctx) => workflow.restore(ctx));
	pi.on("session_shutdown", () => workflow.invalidate());
}
