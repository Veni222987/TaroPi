import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	agentCoordinationText, MAX_AGENTS, parseStoredAgents, renderAgentSection, stripAgentSection, validateAgentAssignments, withAgentSection,
} from "./assignments.ts";

const main = "/repo/app";
const plan = "计划标题：任务\n\n### 方案总览\n内容\n\n1. 步骤\n";

describe("子会话分工校验", () => {
	it("默认不派发，规范化路径并限制数量、名称与分支", () => {
		expect(validateAgentAssignments(undefined, main)).toEqual([]);
		const agents = validateAgentAssignments([
			{ name: " 后端 ", cwd: "../backend", task: "实现接口", branch: " feat/api " },
			{ name: "前端", cwd: "/repo/frontend", task: "实现页面" },
		], main);
		expect(agents).toEqual([
			{ name: "后端", cwd: path.resolve(main, "../backend"), task: "实现接口", branch: "feat/api" },
			{ name: "前端", cwd: "/repo/frontend", task: "实现页面" },
		]);
		expect(() => validateAgentAssignments(Array.from({ length: MAX_AGENTS + 1 }, (_, i) => ({ name: `a${i}`, cwd: `/repo/${i}`, task: "x" })), main)).toThrow("最多");
		expect(() => validateAgentAssignments([{ name: "x", cwd: "/repo/one", task: "a" }, { name: "x", cwd: "/repo/two", task: "b" }], main)).toThrow("重复");
		expect(() => validateAgentAssignments([{ name: "一二三四五六七八九十一二三四五六七八九十一", cwd: "/repo/one", task: "a" }], main)).toThrow("20");
		expect(() => validateAgentAssignments([{ name: "x", cwd: "/repo/one", task: "a", branch: "-bad" }], main)).toThrow("分支名");
	});
	it("cwd 缺省为主会话目录，允许同目录写任务并共用目录", () => {
		const agents = validateAgentAssignments([
			{ name: "记录", task: "写文档" },
			{ name: "后端", cwd: main, task: "实现接口" },
			{ name: "前端", cwd: "/repo/one", task: "实现页面" },
			{ name: "测试", cwd: "/repo/one", task: "写测试" },
		], main);
		expect(agents).toEqual([
			{ name: "记录", cwd: main, task: "写文档" },
			{ name: "后端", cwd: main, task: "实现接口" },
			{ name: "前端", cwd: "/repo/one", task: "实现页面" },
			{ name: "测试", cwd: "/repo/one", task: "写测试" },
		]);
	});
	it("branch 不能配主会话目录，同目录不能配不同 branch", () => {
		expect(() => validateAgentAssignments([{ name: "x", cwd: main, task: "a", branch: "feat/a" }], main)).toThrow("branch");
		expect(() => validateAgentAssignments([{ name: "x", task: "a", branch: "feat/a" }], main)).toThrow("branch");
		expect(() => validateAgentAssignments([
			{ name: "x", cwd: "/repo/one", task: "a", branch: "feat/a" },
			{ name: "y", cwd: "/repo/one", task: "b", branch: "feat/b" },
		], main)).toThrow("branch 必须一致");
		expect(validateAgentAssignments([
			{ name: "x", cwd: "/repo/one", task: "a", branch: "feat/a" },
			{ name: "y", cwd: "/repo/one", task: "b", branch: "feat/a" },
		], main)).toHaveLength(2);
	});
});

describe("计划正文中的分工小节", () => {
	it("追加标准小节并可幂等替换，不破坏计划标题和编号步骤", () => {
		const agents = [{ name: "后端", cwd: "/repo/backend", task: "实现接口", branch: "feat/api" }];
		const withSection = withAgentSection(plan, agents);
		expect(withSection).toContain("### 子会话分工");
		expect(withSection).toContain("**后端**");
		expect(withSection).toContain("分支 `feat/api`");
		expect(withAgentSection(withSection, agents)).toBe(withSection);
		expect(stripAgentSection(withSection)).toBe(plan.trimEnd());
		expect(withAgentSection(withSection, [])).toBe(plan.trimEnd());
		expect(renderAgentSection([])).toBe("");
	});
	it("与主会话同目录时不写目录，独立目录仍写出路径与分支", () => {
		const agents = [
			{ name: "记录", cwd: main, task: "写文档" },
			{ name: "后端", cwd: "/repo/backend", task: "实现接口", branch: "feat/api" },
		];
		const section = renderAgentSection(agents, main);
		expect(section).toContain("- **记录**：写文档");
		expect(section).not.toContain(`- **记录**（\`${main}\``);
		expect(section).toContain("- **后端**（`/repo/backend`，分支 `feat/api`）：实现接口");
		expect(withAgentSection(plan, agents, main)).toContain(section);
	});
	it("恢复元数据时拒绝非法分工", () => {
		const agents = [{ name: "后端", cwd: "/repo/backend", task: "实现接口" }];
		expect(parseStoredAgents(agents)).toEqual(agents);
		expect(parseStoredAgents([])).toBeUndefined();
		expect(parseStoredAgents([{ name: "", cwd: "/repo", task: "x" }])).toBeUndefined();
		expect(parseStoredAgents("bad")).toBeUndefined();
		expect(parseStoredAgents(undefined)).toBeUndefined();
	});
});

describe("主会话协调规则", () => {
	it("有分工时要求主会话等待、回归并修复，没有分工时不输出", () => {
		expect(agentCoordinationText(undefined, true)).toBe("");
		expect(agentCoordinationText([], false)).toBe("");
		const text = agentCoordinationText([{ name: "后端", cwd: "/repo/backend", task: "实现接口" }], true);
		expect(text).toContain("子会话分工（已派发");
		expect(text).toContain("「后端」/repo/backend：实现接口");
		expect(text).toContain("优先于通用实施规则");
		expect(text).toContain("等待期间不实现、不提前验证、不轮询");
		expect(text).toContain("核对各结果和实际 diff");
		expect(text).toContain("由主会话修复或补完");
		expect(text).not.toContain("主会话也承担自己的任务");
	});
});
