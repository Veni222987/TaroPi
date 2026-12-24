import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	KeybindingsManager as TuiKeybindingsManager,
	TUI_KEYBINDINGS,
	setKeybindings,
	stripTerminalSequences,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { SubAgentEditor, type SubAgentEditorActions, type SubAgentEditorHeader } from "./editor.ts";

const APP_KEYBINDINGS = {
	"app.interrupt": { defaultKeys: "ctrl+c", description: "Cancel or abort" },
	"app.clear": { defaultKeys: "ctrl+c", description: "Clear editor" },
	"app.exit": { defaultKeys: "ctrl+d", description: "Exit when editor is empty" },
	"app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tool output" },
	"app.thinking.toggle": { defaultKeys: "ctrl+t", description: "Toggle thinking blocks" },
	"app.clipboard.pasteImage": { defaultKeys: "ctrl+v", description: "Paste" },
};

function createKeybindings(): KeybindingsManager {
	const definitions = { ...TUI_KEYBINDINGS, ...APP_KEYBINDINGS };
	const manager = new TuiKeybindingsManager(definitions as never, {});
	setKeybindings(manager);
	return manager as unknown as KeybindingsManager;
}

function createTheme(): Theme {
	const tint = (text: string) => `\x1b[36m${text}\x1b[0m`;
	const fg = vi.fn((_color: string, text: string) => tint(text));
	const bg = vi.fn((_color: string, text: string) => text);
	const theme = {
		fg,
		bg,
		bold: (text: string) => text,
		getThinkingBorderColor: () => (text: string) => `\x1b[90m${text}\x1b[0m`,
	} as unknown as Theme;
	return theme;
}

function createTui() {
	const writes: string[] = [];
	return {
		writes,
		tui: {
			terminal: { columns: 80, rows: 24, kittyProtocolActive: false },
			requestRender: vi.fn(),
			addInputListener: vi.fn(() => () => undefined),
		} as never,
	};
}

function createActions(): SubAgentEditorActions & Record<string, ReturnType<typeof vi.fn>> {
	return {
		submit: vi.fn(),
		escape: vi.fn(),
		switchView: vi.fn(),
		jumpToLatest: vi.fn(),
		interrupt: vi.fn(),
		toggleTools: vi.fn(),
		toggleThinking: vi.fn(),
		changed: vi.fn(),
	} as never;
}

const runningHeader = (): SubAgentEditorHeader => ({ name: "后端", status: "运行中", statusColor: "accent", elapsed: "1m2s" });

function makeEditor(header = runningHeader) {
	const theme = createTheme();
	const keybindings = createKeybindings();
	const actions = createActions();
	const { tui } = createTui();
	const editor = new SubAgentEditor(tui, { theme, keybindings, getHeader: header, actions, paddingX: 1 });
	return { editor, actions, theme };
}

function topBorder(editor: SubAgentEditor, width: number, hiddenLineCount = 0): string {
	return (editor as unknown as { renderTopBorder(width: number, hiddenLineCount: number): string }).renderTopBorder(width, hiddenLineCount);
}

beforeAll(() => {
	createKeybindings();
});

describe("子会话输入框上边框", () => {
	it("宽终端显示名称、状态、耗时与按键提示，宽度精确", () => {
		const { editor } = makeEditor();
		const line = topBorder(editor, 80);
		const plain = stripTerminalSequences(line);
		expect(plain.startsWith("── 后端 · 运行中 · 1m2s ")).toBe(true);
		expect(plain.endsWith(" Esc 返回 · Ctrl+R 切换 ──")).toBe(true);
		expect(visibleWidth(line)).toBe(80);
	});

	it("窄终端先去掉提示、再截短中文名称并保持宽度", () => {
		const { editor } = makeEditor();
		const medium = topBorder(editor, 32);
		const mediumPlain = stripTerminalSequences(medium);
		expect(mediumPlain).not.toContain("Esc 返回");
		expect(mediumPlain).toContain("后端");
		expect(visibleWidth(medium)).toBe(32);

		const tiny = topBorder(editor, 12);
		expect(visibleWidth(tiny)).toBe(12);
		expect(stripTerminalSequences(tiny)).not.toContain("后端");
	});

	it("多行溢出时保留 ↑ N more，空间不足时优先于按键提示", () => {
		const { editor } = makeEditor();
		const wide = topBorder(editor, 80, 3);
		const widePlain = stripTerminalSequences(wide);
		expect(widePlain).toContain("↑ 3 more");
		expect(widePlain).toContain("Esc 返回 · Ctrl+R 切换");
		expect(visibleWidth(wide)).toBe(80);

		const narrow = topBorder(editor, 40, 2);
		const narrowPlain = stripTerminalSequences(narrow);
		expect(narrowPlain).toContain("↑ 2 more");
		expect(narrowPlain).not.toContain("Esc 返回");
		expect(visibleWidth(narrow)).toBe(40);
	});

	it("长名称在宽终端也会截断而不挤掉状态和提示", () => {
		const { editor } = makeEditor(() => ({ name: "非常非常非常长的一个子会话名称用于测试截断行为", status: "运行中", statusColor: "accent", elapsed: "59s" }));
		const line = topBorder(editor, 60);
		const plain = stripTerminalSequences(line);
		expect(plain).toContain("…");
		expect(plain).toContain("运行中");
		expect(plain).toContain("Esc 返回 · Ctrl+R 切换");
		expect(visibleWidth(line)).toBe(60);
	});
});

describe("子会话输入框按键", () => {
	it("保留 Esc 返回、Ctrl+R 切换、Ctrl+F 回到底部，且不被 app.interrupt=ctrl+c 干扰", () => {
		const { editor, actions } = makeEditor();
		editor.handleInput("\x1b");
		expect(actions.escape).toHaveBeenCalledTimes(1);
		editor.handleInput("\x12");
		expect(actions.switchView).toHaveBeenCalledTimes(1);
		editor.handleInput("\x06");
		expect(actions.jumpToLatest).toHaveBeenCalledTimes(1);
		editor.handleInput("\x03");
		expect(actions.interrupt).toHaveBeenCalledTimes(1);
	});

	it("Ctrl+O / Ctrl+T 只切换当前视图，不键入字符", () => {
		const { editor, actions } = makeEditor();
		editor.handleInput("\x0f");
		expect(actions.toggleTools).toHaveBeenCalledTimes(1);
		editor.handleInput("\x14");
		expect(actions.toggleThinking).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
	});

	it("普通编辑、中文输入和提交交给原生编辑器", () => {
		const { editor, actions } = makeEditor();
		editor.handleInput("你");
		editor.handleInput("好");
		expect(editor.getText()).toBe("你好");
		expect(actions.submit).not.toHaveBeenCalled();
		editor.handleInput("\r");
		expect(actions.submit).toHaveBeenCalledWith("你好");
		expect(editor.getText()).toBe("");
	});
});
