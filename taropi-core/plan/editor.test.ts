import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openPlanInExternalEditor, resolveExternalEditorCommand } from "./editor.ts";

const directories: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function context(custom?: ExtensionContext["ui"]["custom"], trusted = false): ExtensionContext {
	const cwd = mkdtempSync(join(tmpdir(), "plan-editor-settings-"));
	directories.push(cwd);
	return {
		cwd,
		mode: "tui",
		hasUI: true,
		isProjectTrusted: () => trusted,
		ui: { custom, notify: vi.fn() },
	} as unknown as ExtensionContext;
}

function editorCommand(script: string): string {
	const directory = mkdtempSync(join(tmpdir(), "plan-editor-command-"));
	directories.push(directory);
	const file = join(directory, "editor.mjs");
	writeFileSync(file, script, { mode: 0o700 });
	return `${process.execPath} ${file}`;
}

describe("计划外部编辑器", () => {
	it("命令优先使用设置，设置失败时按 VISUAL、EDITOR 和平台默认值回退", () => {
		const ctx = context();
		const settings = { getExternalEditorCommand: vi.fn(() => " configured ") };
		vi.spyOn(SettingsManager, "create").mockReturnValue(settings as unknown as SettingsManager);
		expect(resolveExternalEditorCommand(ctx)).toBe("configured");
		expect(SettingsManager.create).toHaveBeenCalledWith(ctx.cwd, undefined, { projectTrusted: false });
		settings.getExternalEditorCommand.mockImplementation(() => { throw new Error("设置损坏"); });
		vi.stubEnv("VISUAL", "visual-editor");
		vi.stubEnv("EDITOR", "editor-fallback");
		expect(resolveExternalEditorCommand(ctx)).toBe("visual-editor");
		vi.stubEnv("VISUAL", "");
		expect(resolveExternalEditorCommand(ctx)).toBe("editor-fallback");
		vi.stubEnv("EDITOR", "");
		expect(resolveExternalEditorCommand(ctx)).toBe(process.platform === "win32" ? "notepad" : "nano");
	});

	it("打开临时副本，停止并恢复 TUI，未改动和去尾换行都保持原正文", async () => {
		const seen = join(tmpdir(), `plan-editor-seen-${process.pid}.txt`);
		directories.push(seen);
		const command = editorCommand(`
			import { readFileSync, writeFileSync } from "node:fs";
			const file = process.argv.at(-1);
			const text = readFileSync(file, "utf8");
			writeFileSync(process.env.PLAN_EDITOR_SEEN, text);
			if (process.env.PLAN_EDITOR_CHANGE === "1") writeFileSync(file, "计划标题：新标题\\n1. 新步骤\\n");
		`);
		vi.stubEnv("PLAN_EDITOR_SEEN", seen);
		vi.spyOn(SettingsManager, "create").mockReturnValue({ getExternalEditorCommand: () => command } as unknown as SettingsManager);
		const stop = vi.fn(), start = vi.fn(), requestRender = vi.fn();
		const custom = vi.fn((factory: (tui: TUI, theme: unknown, keybindings: unknown, done: (result: undefined) => void) => Component) => {
			const component = factory({ stop, start, requestRender } as unknown as TUI, {}, {}, () => undefined);
			expect(component.render(80)).toEqual([]);
			component.invalidate();
			return new Promise(() => undefined);
		});
		const ctx = context(custom as unknown as ExtensionContext["ui"]["custom"]);
		const original = "计划标题：旧标题\r\n1. 旧步骤";
		expect(await openPlanInExternalEditor(ctx, original)).toEqual({ status: "unchanged", text: original });
		expect(stop).toHaveBeenCalledTimes(1);
		expect(start).toHaveBeenCalledTimes(1);
		expect(requestRender).toHaveBeenCalledWith(true);
		expect(readFileSync(seen, "utf8")).toBe(original);
		vi.stubEnv("PLAN_EDITOR_CHANGE", "1");
		expect(await openPlanInExternalEditor(ctx, original)).toEqual({ status: "updated", text: "计划标题：新标题\n1. 新步骤" });
	});

	it("编辑器缺失、非零退出、无 custom 和已中断都安全降级", async () => {
		vi.spyOn(SettingsManager, "create").mockReturnValue({ getExternalEditorCommand: () => "missing-plan-editor --wait" } as unknown as SettingsManager);
		const stop = vi.fn(), start = vi.fn();
		const custom = vi.fn((factory: (tui: TUI, theme: unknown, keybindings: unknown, done: (result: undefined) => void) => Component) => {
			const component = factory({ stop, start, requestRender: vi.fn() } as unknown as TUI, {}, {}, () => undefined);
			expect(component).toMatchObject({ render: expect.any(Function) });
			return new Promise(() => undefined);
		});
		const ctx = context(custom as unknown as ExtensionContext["ui"]["custom"]);
		const missing = await openPlanInExternalEditor(ctx, "1. 原步骤");
		expect(missing.status).toBe("failed");
		if (missing.status === "failed") expect(missing.message).toContain("missing-plan-editor");
		expect(start).toHaveBeenCalledTimes(1);

		const failing = editorCommand("process.exit(7);");
		vi.mocked(SettingsManager.create).mockReturnValue({ getExternalEditorCommand: () => failing } as unknown as SettingsManager);
		const failed = await openPlanInExternalEditor(ctx, "1. 原步骤");
		expect(failed).toMatchObject({ status: "failed", message: expect.stringContaining("退出码 7") });

		const unsupported = context();
		expect(await openPlanInExternalEditor(unsupported, "1. 原步骤")).toEqual({ status: "failed", message: "当前界面不支持启动外部编辑器" });
		const controller = new AbortController(); controller.abort();
		expect(await openPlanInExternalEditor(ctx, "1. 原步骤", controller.signal)).toEqual({ status: "cancelled" });
		expect(custom).toHaveBeenCalledTimes(2);
	});
});
