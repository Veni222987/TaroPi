import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	MAX_AGENTS, parseStoredAgents, renderAgentSection, stripAgentSection, validateAgentAssignments, withAgentSection,
} from "./assignments.ts";

const main = "/repo/app";
const plan = "计划标题：任务\n\n### 方案总览\n内容\n\n1. 步骤\n";

describe("子会话分工校验", () => {
	it("默认不派发，规范化路径并限制数量、名称与目录", () => {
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
		expect(() => validateAgentAssignments([{ name: "x", cwd: "/repo/one", task: "a" }, { name: "y", cwd: "/repo/one", task: "b" }], main)).toThrow("工作目录重复");
		expect(() => validateAgentAssignments([{ name: "x", cwd: main, task: "修改文件" }], main)).toThrow("主会话目录");
		expect(validateAgentAssignments([{ name: "x", cwd: main, task: "只读检查" }], main)[0]?.cwd).toBe(main);
		expect(() => validateAgentAssignments([{ name: "x", cwd: "/repo/one", task: "a", branch: "-bad" }], main)).toThrow("分支名");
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
	it("恢复元数据时拒绝非法分工", () => {
		const agents = [{ name: "后端", cwd: "/repo/backend", task: "实现接口" }];
		expect(parseStoredAgents(agents)).toEqual(agents);
		expect(parseStoredAgents([])).toBeUndefined();
		expect(parseStoredAgents([{ name: "", cwd: "/repo", task: "x" }])).toBeUndefined();
		expect(parseStoredAgents("bad")).toBeUndefined();
		expect(parseStoredAgents(undefined)).toBeUndefined();
	});
});
