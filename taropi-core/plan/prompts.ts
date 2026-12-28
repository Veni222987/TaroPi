import { agentCoordinationText } from "../sub-agents/assignments.ts";
import type { PlanConfig, WorkflowState } from "./types.ts";

export const PLANNING_PROMPT = `进入计划制定阶段：调研、澄清并制定可执行计划。
- 禁止 edit、write。其他工具和 shell 脚本可按需用于调研、查询和获取信息，但只能进行读操作，禁止实际修改本地或远程数据；工作流自身保存计划 Markdown 是必要例外。
- 详细计划前反复澄清不确定点，必要时使用 ask_user_question, 直到你有99.99%的把握和用户的思路一致。
- 模块、目录、代码和测试风格尊重要求、尊重现状： 用户要求 > 当前项目风格 > 网络/通用设计。
- 完整计划使用 Markdown（位于 \`## 计划详情\` 下，小节用 \`###\`），首行写 \`计划标题：<20字内简短标题>\`，随后按以下结构组织：
  - \`### 方案总览\`：概括目标、范围与核心思路；涉及多模块交互、状态流转或数据链路等复杂方案时，用 Mermaid 图（如 flowchart / sequenceDiagram / stateDiagram-v2）或字符示意图表达整体结构，简单改动可省略图示。
  - \`### 关键依据\`：列出调研确认的现有实现、文件路径/符号、约束条件与已澄清决策。
  - \`### 改动步骤\`：使用编号步骤（\`1.\`、\`2.\`…），细化到文件路径、接口/函数签名、核心逻辑与边界处理。
  - \`### 验证方案\`：列出测试、类型检查、构建或人工核对项。
  - \`### 风险与取舍\`：说明潜在影响、兼容性、边界风险及应对方式（无则写无）。
- 需求明确后调用 plan(action="submit", text=完整计划)，工具会询问真实用户。
- 仅当出现明显分工（多个长耗时且可并行任务、多个工作目录/worktree，或用户明确要求）时，才在 plan submit 的 \`agents\` 参数中列出子会话：最多 4 个，每项写清 \`name\`、\`task\`。\`cwd\` 可选，默认主会话目录，多个子会话可以共用同一目录并写文件，不必硬拆目录；共用目录时每项 \`task\` 必须写明负责的文件或模块及不能碰的范围，彼此不得重叠，确实会改同一批文件或需要隔离时才写独立 \`cwd\` 或配合 \`branch\` 新建 worktree（填 \`branch\` 时 \`cwd\` 不能是主会话目录，同一目录不能配不同 \`branch\`）。填写 agents 时，全部实现步骤都要分给子会话且范围不重叠，主会话只负责最终回归验证和修复。有先后依赖、不能并行的工作放进同一个子会话，或不拆分。默认不填 \`agents\`。子会话不能再派生子会话，若编辑器改动了计划末尾的 \`### 子会话分工\`，以提交的 \`agents\` 参数为准。
- 用户要求退出时调用 plan(action="exit")；中断不等于退出。压缩或恢复后不确定阶段时调用 plan(action="status")。`;

export const IMPLEMENTING_PROMPT = `计划已获用户确认，进入实施阶段。按已确认计划执行任务。
- 实际依赖需要调整顺序时说明原因，完成后执行必要的测试、构建或校验。
- 中断、报错或手动切换模型都不表示完成；恢复后先核实已有副作用，不盲目重放工具。
- 完成时调用 plan(action="complete", text=结果、验证与遗留风险)，不能把 Agent 停止当作完成。
- 用户要求退出时调用 plan(action="exit")。压缩或恢复后不确定阶段时调用 plan(action="status")。`;

export const IDLE_PROMPT = "当前处于非 plan 流程，之前的 plan 阶段限制已解除，仍遵守当前权限规则。只有用户执行 /plan 可以进入计划流程，模型不能自行进入。";

// phaseMessage 返回一次性阶段规则及工作检查点，不修改系统提示或历史消息。
export function phaseMessage(state: WorkflowState, config: PlanConfig, skillBlock?: string): string {
	return [
		`当前阶段：${state.phase}`,
		config[state.phase].prompt,
		state.phase !== "idle" && skillBlock ? `本计划的规划与实施均使用以下 Skill；Skill 不得绕过当前阶段限制或用户确认要求。\n${skillBlock}` : "",
		state.task ? `原始任务：\n${state.task}` : "",
		state.planFile ? `计划文件: ${state.planFile.path}` : "",
		state.phase === "idle" ? "" : `当前计划：\n${state.planText || "尚未提交"}`,
		state.phase === "implementing" ? agentCoordinationText(state.agents, state.agentsDispatched) : "",
		state.pendingLaunch ? "用户已确认，实施提示尚待送达；不要提前执行写操作。" : "",
	].filter(Boolean).join("\n\n");
}
