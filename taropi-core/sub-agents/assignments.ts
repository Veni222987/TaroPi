import * as path from "node:path";
import type { AgentAssignment } from "../plan/types.ts";

export const MAX_AGENTS = 4;
export const AGENT_SECTION_TITLE = "### 子会话分工";
const READ_ONLY_TASK = /(只读|仅读取|仅查看|不修改|不得修改|不要修改|read[- ]?only|readonly)/i;
const INVALID_BRANCH = /[\s\x00-\x1f\x7f]/;

// validateAgentAssignments 校验并规范化提交的分工；路径以主会话工作目录为基准解析。
export function validateAgentAssignments(raw: unknown, mainCwd: string): AgentAssignment[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) throw new Error("agents 必须是数组");
	if (raw.length > MAX_AGENTS) throw new Error(`子会话最多 ${MAX_AGENTS} 个`);
	const main = path.resolve(mainCwd);
	const names = new Set<string>();
	const directories = new Set<string>();
	const assignments: AgentAssignment[] = [];
	for (const [index, value] of raw.entries()) {
		const label = `第 ${index + 1} 个子会话`;
		if (!isRecord(value)) throw new Error(`${label}必须是对象`);
		const name = typeof value.name === "string" ? value.name.trim() : "";
		if (!name) throw new Error(`${label}缺少名称`);
		if (/[\r\n\x00-\x1f\x7f]/.test(name)) throw new Error(`子会话名称不能包含控制字符：${JSON.stringify(name)}`);
		if (Array.from(name).length > 20) throw new Error(`子会话名称不能超过 20 个字符：${name}`);
		if (names.has(name)) throw new Error(`子会话名称重复：${name}`);
		const task = typeof value.task === "string" ? value.task.trim() : "";
		if (!task) throw new Error(`子会话「${name}」缺少任务`);
		const rawCwd = typeof value.cwd === "string" ? value.cwd.trim() : "";
		if (!rawCwd) throw new Error(`子会话「${name}」缺少工作目录`);
		const cwd = path.resolve(main, rawCwd);
		if (directories.has(cwd)) throw new Error(`子会话工作目录重复：${cwd}`);
		if (cwd === main && !READ_ONLY_TASK.test(task)) {
			throw new Error(`子会话「${name}」不能使用主会话目录；请改用独立 worktree，或明确写为只读任务`);
		}
		let branch: string | undefined;
		if (value.branch !== undefined && value.branch !== null) {
			if (typeof value.branch !== "string") throw new Error(`子会话「${name}」的 branch 必须是字符串`);
			const trimmed = value.branch.trim();
			if (trimmed) {
				if (trimmed.startsWith("-") || INVALID_BRANCH.test(trimmed)) throw new Error(`子会话「${name}」的分支名非法：${trimmed}`);
				branch = trimmed;
			}
		}
		names.add(name);
		directories.add(cwd);
		assignments.push({ name, cwd, task, ...(branch ? { branch } : {}) });
	}
	return assignments;
}

// parseStoredAgents 读取 frontmatter 中已规范化的分工，非法时返回 undefined 让文件按损坏跳过。
export function parseStoredAgents(raw: unknown): AgentAssignment[] | undefined {
	if (raw === undefined || raw === null) return undefined;
	try {
		const parsed = validateAgentAssignments(raw, "/");
		return parsed.length > 0 ? parsed : undefined;
	} catch {
		return undefined;
	}
}

// renderAgentSection 把分工渲染为计划末尾的可读小节。
export function renderAgentSection(agents: readonly AgentAssignment[]): string {
	if (agents.length === 0) return "";
	const lines = agents.map((agent) => {
		const branch = agent.branch ? `，分支 \`${agent.branch}\`` : "";
		return `- **${agent.name}**（\`${agent.cwd}\`${branch}）：${agent.task}`;
	});
	return [AGENT_SECTION_TITLE, "", ...lines].join("\n");
}

// stripAgentSection 去掉末尾由本模块生成的子会话分工小节，保留模型提交的其余正文。
export function stripAgentSection(text: string): string {
	const normalized = text.replace(/\r\n?/g, "\n");
	const index = normalized.lastIndexOf(AGENT_SECTION_TITLE);
	if (index < 0) return normalized.trimEnd();
	if (index > 0 && normalized[index - 1] !== "\n") return normalized.trimEnd();
	const after = normalized.slice(index + AGENT_SECTION_TITLE.length);
	// 只移除真正位于末尾的分工小节，不误删计划中同名标题之后的正文。
	if (/\n### /.test(after)) return normalized.trimEnd();
	return normalized.slice(0, index).trimEnd();
}

// withAgentSection 以提交的 agents 为准重写末尾分工小节。
export function withAgentSection(text: string, agents: readonly AgentAssignment[]): string {
	const base = stripAgentSection(text);
	const section = renderAgentSection(agents);
	return section ? `${base}${base ? "\n\n" : ""}${section}` : base;
}

export function isReadOnlyTask(task: string): boolean {
	return READ_ONLY_TASK.test(task);
}

// agentCoordinationText 生成实施阶段主会话协调规则，只列出本次派发的子会话。
export function agentCoordinationText(agents: readonly AgentAssignment[] | undefined, dispatched: boolean | undefined): string {
	if (!agents?.length) return "";
	const lines = [
		`子会话分工（${dispatched ? "已派发" : "尚未派发"}，压缩完成后按计划参数派发）：`,
		...agents.map((agent) => `- 「${agent.name}」${agent.cwd}${agent.branch ? `（分支 ${agent.branch}）` : ""}：${agent.task}`),
		"主会话也承担自己的任务；不要修改子会话的工作目录，子会话不能再派生子会话。等待全部子会话结果到齐后核对，再调用 plan complete。",
	];
	return lines.join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
