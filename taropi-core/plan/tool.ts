import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PlanWorkflow } from "./workflow.ts";

const AGENT_PARAMETERS = Type.Object({
	name: Type.String({ description: "子会话名称，最多 20 个字符，分发时立即用于会话命名和切换" }),
	cwd: Type.Optional(Type.String({ description: "子会话工作目录，可相对主会话目录；缺省为主会话目录，可与主会话及其他子会话共用" })),
	task: Type.String({ description: "交给该子会话的独立任务与边界；共用目录时写明负责的文件或模块及不能碰的范围" }),
	branch: Type.Optional(Type.String({ description: "cwd 不存在时据此创建 git worktree 的分支名" })),
});

const PLAN_PARAMETERS = Type.Object({
	action: StringEnum(["status", "submit", "complete", "exit"] as const),
	text: Type.Optional(Type.String({ description: "submit 的完整计划，或 complete 的结果、验证和风险" })),
	agents: Type.Optional(Type.Array(AGENT_PARAMETERS, { maxItems: 4, description: "仅存在明显分工时填写；确认后在实施前按此派发子会话，默认不填" })),
});

// registerPlanTool 注册固定声明的顺序流转工具，模型不能借工具进入计划模式。
export function registerPlanTool(pi: ExtensionAPI, workflow: PlanWorkflow): void {
	pi.registerTool({
		name: "plan",
		label: "Plan",
		description: "管理由用户 /plan 启动的三态工作流：status 查询状态和规则；submit 提交完整计划并由真实用户选择实施、回主输入框补充或暂不决定，后两者停止本轮并保持计划中等待用户；存在明显分工时可同时提交 agents 子会话分工数组，用户确认并压缩上下文后、实施规则下发前一次性派发并命名子会话，全部实现交给子会话，主会话等待全部结束后做回归验证和修复；complete 明确完成；exit 仅在用户明确要求时退出。不能自行进入计划模式。",
		promptSnippet: "查询或流转用户 /plan 启动的工作流",
		promptGuidelines: ["只有用户 /plan 可以进入计划模式。计划中提交完整计划用 plan submit，并将 submit 单独放在工具批次中；选择补充或取消后等待用户从主输入框继续，不自动重试。只有出现多个长耗时且可并行任务、多个工作目录/worktree 或用户明确要求时才填写 agents，最多 4 个；cwd 可省略以共用主会话目录，此时须在 task 中明确划分文件或模块边界，确实会改同一批文件时才用独立 cwd/worktree；填写 agents 时，全部实现步骤都要分给子会话且范围不重叠，主会话只负责最终回归验证和修复；有先后依赖、不能并行的工作放进同一个子会话，或不拆分。默认不派发子会话。只有用户明确要求退出时调用 plan exit；实施完毕用 plan complete 附验证摘要。压缩或恢复后不确定阶段时调用 plan status。"],
		exposure: "model-only",
		executionMode: "sequential",
		parameters: PLAN_PARAMETERS,
		async execute(_id, params, signal, _onUpdate, ctx) {
			const result = await workflow.dispatch(params as Parameters<typeof workflow.dispatch>[0], ctx, signal);
			return { content: [{ type: "text", text: result.text }], details: undefined, terminate: result.terminate };
		},
	});
}
