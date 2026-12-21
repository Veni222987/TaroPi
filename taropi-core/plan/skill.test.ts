import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { completePlanSkillArguments, loadPlanSkillBlock, parsePlanInput } from "./skill.ts";

type Command = ReturnType<ExtensionAPI["getCommands"]>[number];

function skill(name: string, path = "/skills/SKILL.md"): Command {
	return { name: `skill:${name}`, source: "skill", description: `说明 ${name}`,
		sourceInfo: { path, source: "local", scope: "temporary", origin: "top-level" } };
}

function api(...commands: Command[]): ExtensionAPI {
	return { getCommands: () => commands } as ExtensionAPI;
}

const pi = api(skill("developer"), skill("daily-report"), skill("developer"), skill("search"),
	{ ...skill("dev-template"), source: "prompt" }, skill("dev-no-file", ""));

describe("/plan Skill 首参数", () => {
	it.each([
		["/", ["developer", "daily-report", "search"]],
		["/d", ["developer", "daily-report"]],
		["/DEV", ["developer"]],
		["/s", ["search", "developer", "daily-report"]],
		["/skill:", ["developer", "daily-report", "search"]],
		["/skill:dev", ["developer"]],
	] as const)("按前缀补全 %s，保留描述并自动补空格", (prefix, names) => {
		expect(completePlanSkillArguments(pi, prefix)).toEqual(names.map((name) => ({
			label: `/skill:${name}`, value: `/skill:${name} `, description: `说明 ${name}`,
		})));
	});
	it.each(["", "dev", "/dev ", "/skill:developer 任务", "/dev\t任务", "任务 /d", "/tmp/file", "/unknown"])("不补全 %s", (prefix) => {
		expect(completePlanSkillArguments(pi, prefix)).toBeNull();
	});
	it.each(["/d", "/skill:dev"])("Pi 补全器仅替换首参数 %s，不提交任务", async (prefix) => {
		const provider = new CombinedAutocompleteProvider([{ name: "plan", getArgumentCompletions: (arg) => completePlanSkillArguments(pi, arg) }], process.cwd(), null);
		const line = `/plan ${prefix}`;
		const suggestions = await provider.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });
		expect(suggestions).not.toBeNull();
		expect(provider.applyCompletion([line], 0, line.length, suggestions!.items[0]!, suggestions!.prefix)).toEqual({
			lines: ["/plan /skill:developer "], cursorLine: 0, cursorCol: "/plan /skill:developer ".length,
		});
	});
	it("仅解析明确的 Skill 首参数，保留多行任务与普通用法", () => {
		expect(parsePlanInput("   ")).toEqual({ kind: "empty" });
		expect(parsePlanInput(" /skill:developer  ")).toEqual({ kind: "missing-task", skillName: "developer" });
		expect(parsePlanInput(" /skill:developer\t实施任务\n第二行 ")).toEqual({ kind: "skill", skillName: "developer", task: "实施任务\n第二行", rawArgs: "/skill:developer\t实施任务\n第二行" });
		for (const task of ["/dev 普通任务", "读 /skill:developer", "/tmp/file"]) expect(parsePlanInput(task)).toEqual({ kind: "plain", task });
	});
	it("按已加载的路径读取正文，找不到、空文件或误用路径时安全降级", () => {
		const dir = mkdtempSync(join(tmpdir(), "plan-skill-"));
		try {
			const path = join(dir, "SKILL.md");
			const pi = api(skill("demo", path), skill("missing", join(dir, "missing.md")));
			writeFileSync(path, "---\nname: demo\n---\n测试正文\n");
			expect(loadPlanSkillBlock(pi, "demo")).toEqual({ block: `<skill name="demo" location="${path}">\nReferences are relative to ${dir}.\n\n测试正文\n</skill>` });
			expect(loadPlanSkillBlock(pi, path)).toMatchObject({ message: expect.stringContaining("未加载") });
			expect(loadPlanSkillBlock(pi, "missing")).toMatchObject({ message: expect.stringContaining("无法读取") });
			writeFileSync(path, "---\nname: demo\n---\n");
			expect(loadPlanSkillBlock(pi, "demo")).toMatchObject({ message: expect.stringContaining("正文为空") });
		} finally { rmSync(dir, { force: true, recursive: true }); }
	});
});
