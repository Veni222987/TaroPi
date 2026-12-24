import {
	initTheme,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	KeybindingsManager as TuiKeybindingsManager,
	Text,
	TUI_KEYBINDINGS,
	TuiAltScreen,
	TuiMainScreen,
	setKeybindings,
	stripTerminalSequences,
	type OverlayHandle,
} from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RenderRegistry } from "./render-registry.ts";
import type { SubAgentManager, SubAgentManagerEvent } from "./manager.ts";
import { openSubAgentView, type SubAgentViewSettings, type SubAgentViewResult } from "./view.ts";

const APP_KEYBINDINGS = {
	"app.interrupt": { defaultKeys: "ctrl+c", description: "Cancel or abort" },
	"app.clear": { defaultKeys: "ctrl+c", description: "Clear editor" },
	"app.exit": { defaultKeys: "ctrl+d", description: "Exit when editor is empty" },
	"app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tool output" },
	"app.thinking.toggle": { defaultKeys: "ctrl+t", description: "Toggle thinking blocks" },
	"app.clipboard.pasteImage": { defaultKeys: "ctrl+v", description: "Paste" },
	"app.message.followUp": { defaultKeys: "alt+enter", description: "Follow up" },
};

const TEST_SETTINGS: SubAgentViewSettings = {
	hideThinkingBlock: true,
	outputPad: 1,
	editorPaddingX: 1,
	autocompleteMaxVisible: 5,
	showImages: false,
	imageWidthCells: 60,
	codeBlockIndent: "  ",
	showLinkUrls: false,
};

const fakeTheme = new Proxy({} as Record<string, unknown>, {
	get: (_target, key) => {
		if (key === "fg" || key === "bg" || key === "bold" || key === "italic") return (_color: string, text: string) => text;
		if (key === "getThinkingBorderColor" || key === "getBashModeBorderColor") return () => (text: string) => text;
		return undefined;
	},
}) as unknown as Theme;

class FakeTerminal {
	columns = 80;
	rows = 16;
	kittyProtocolActive = false;
	private onInput?: (data: string) => void;
	start(onInput: (data: string) => void): void {
		this.onInput = onInput;
	}
	stop(): void {}
	drainInput(): Promise<void> { return Promise.resolve(); }
	write(): void {}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
	send(data: string): void { this.onInput?.(data); }
}

type AnyTui = TuiAltScreen | TuiMainScreen;

function createKeybindings(): KeybindingsManager {
	const definitions = { ...TUI_KEYBINDINGS, ...APP_KEYBINDINGS };
	const manager = new TuiKeybindingsManager(definitions as never, {});
	setKeybindings(manager);
	return manager as unknown as KeybindingsManager;
}

const activeTuis: AnyTui[] = [];

afterEach(() => {
	for (const tui of activeTuis.splice(0)) {
		try { tui.stop(); } catch { /* 测试清理忽略。 */ }
	}
});

function createHarness(mode: "fullscreen" | "regular", withMainChat = true) {
	const terminal = new FakeTerminal();
	const tui: AnyTui = mode === "fullscreen"
		? new TuiAltScreen(terminal as never, false, "/tmp", {})
		: new TuiMainScreen(terminal as never, false, "/tmp");
	activeTuis.push(tui);
	const keybindings = createKeybindings();
	let chat: Container | undefined;
	if (withMainChat) {
		const document = new Container();
		chat = new Container();
		for (let index = 0; index < 30; index++) chat.addChild(new Text(`主会话-${index}`, 0, 0));
		document.addChild(chat);
		tui.addChild(document);
	}
	tui.start();
	return { terminal, tui, keybindings, get chat() { return chat; } };
}

function screenOf(tui: AnyTui): string {
	tui.renderNow(true);
	const state = tui as unknown as { previousScreen?: string[]; previousLines?: string[] };
	const lines = state.previousScreen ?? state.previousLines ?? [];
	return lines.map((line) => stripTerminalSequences(line)).join("\n");
}

function historyMessages(count = 20): unknown[] {
	return Array.from({ length: count }, (_, index) => ({
		role: "user", content: [{ type: "text", text: `历史-${index}` }], timestamp: index,
	}));
}

interface FakeRun {
	id: string; name: string; cwd: string; task: string; parentSessionId: string;
	status: "running" | "waiting" | "completed" | "failed" | "interrupted";
	startedAt: number; endedAt?: number;
}

function createManager(initialMessages: unknown[] = historyMessages()) {
	const listeners = new Set<(event: SubAgentManagerEvent) => void>();
	let run: FakeRun = {
		id: "run-1", name: "后端", cwd: "/tmp/backend", task: "实现接口",
		parentSessionId: "parent", status: "running", startedAt: Date.now() - 3000,
	};
	let messages = initialMessages;
	const manager = {
		getRun: vi.fn(() => run),
		getMessages: vi.fn(async () => messages),
		getThinkingLevel: vi.fn(async () => "off"),
		subscribe: vi.fn((listener: (event: SubAgentManagerEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		}),
		sendInput: vi.fn(async () => undefined),
		abortRun: vi.fn(async () => undefined),
		emitRecord(record: Record<string, unknown>): void {
			for (const listener of listeners) listener({ type: "session_event", runId: "run-1", record: record as never });
		},
		setRun(next: Partial<FakeRun>): void {
			run = { ...run, ...next };
			for (const listener of listeners) listener({ type: "state" });
		},
		setMessages(next: unknown[]): void { messages = next; },
		listenerCount: () => listeners.size,
	};
	return manager;
}

type ViewComponent = { focused: boolean; render(width: number): readonly string[]; handleInput?(data: string): void; dispose?(): void };

interface OpenedView {
	result: Promise<SubAgentViewResult>;
	component: ViewComponent;
	handle: OverlayHandle | undefined;
	opened: Promise<ViewComponent>;
}

function openView(manager: ReturnType<typeof createManager>, harness: ReturnType<typeof createHarness>, registry = new RenderRegistry()): OpenedView {
	let component: ViewComponent | undefined;
	let handle: OverlayHandle | undefined;
	let settled = false;
	let openedResolve: ((value: ViewComponent) => void) | undefined;
	const opened = new Promise<ViewComponent>((resolve) => { openedResolve = resolve; });
	const ctx = {
		mode: "tui", hasUI: true, cwd: "/tmp", isProjectTrusted: () => false,
		ui: {
			notify: vi.fn(),
			getToolsExpanded: () => false,
			custom: vi.fn((factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: SubAgentViewResult) => void) => unknown, options: { overlayOptions?: unknown }) => {
				return new Promise<SubAgentViewResult>((resolve) => {
					const done = (value: SubAgentViewResult) => {
						if (settled) return;
						settled = true;
						handle?.hide();
						component?.dispose?.();
						resolve(value);
					};
					Promise.resolve(factory(harness.tui, fakeTheme, harness.keybindings, done)).then((created) => {
						component = created as ViewComponent;
						handle = harness.tui.showOverlay(component as never, options.overlayOptions as never);
						openedResolve?.(component!);
					});
				});
			}),
		},
	} as unknown as ExtensionContext;
	const result = openSubAgentView(ctx, manager as unknown as SubAgentManager, "run-1", {
		registry, settings: TEST_SETTINGS, cwd: "/tmp", projectTrusted: false, toolsExpanded: false,
	});
	return {
		result,
		opened,
		get component() {
			if (!component) throw new Error("视图尚未打开");
			return component;
		},
		get handle() { return handle; },
	};
}

async function waitOpened(opened: OpenedView): Promise<void> {
	await opened.opened;
}

function openDialog(tui: AnyTui, onKey?: (data: string) => boolean) {
	let focused = false;
	const dialog = {
		get focused() { return focused; },
		set focused(value: boolean) { focused = value; },
		render: () => ["[确认框]"],
		invalidate: () => undefined,
		handleInput: (data: string) => { onKey?.(data); },
	};
	const handle = tui.showOverlay(dialog as never, { anchor: "center", width: 20 });
	return { dialog, handle };
}

function demoRegistry(): RenderRegistry {
	const registry = new RenderRegistry();
	const renderers = {
		renderCall: (args: unknown) => new Text(`CALL:${JSON.stringify(args)}`, 0, 0),
		renderResult: (result: { content: Array<{ text?: string }> }, options: { expanded?: boolean }) => new Text(
			`RESULT:${result.content.map((part) => part.text ?? "").join("")}${options.expanded ? ":EXP" : ""}`,
			0, 0,
		),
	} as unknown as ToolRenderers;
	registry.addToolRenderer((name, next) => (name === "demo" ? renderers : next()));
	return registry;
}

function thinkingMessages(): unknown[] {
	return [
		{ role: "user", content: [{ type: "text", text: "任务" }] },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "SECRET_THINKING" },
				{ type: "text", text: "回复" },
				{ type: "toolCall", id: "c1", name: "demo", arguments: { x: 1 } },
			],
			stopReason: "stop",
		},
		{ role: "toolResult", toolCallId: "c1", toolName: "demo", content: [{ type: "text", text: "ok" }], isError: false },
	];
}

beforeAll(() => {
	initTheme("dark", false);
});

describe("子会话实时视图", () => {
	it("非 TUI 模式只提示并返回主会话", async () => {
		const notify = vi.fn();
		const ctx = { mode: "rpc", hasUI: true, ui: { notify, custom: vi.fn() } } as unknown as ExtensionContext;
		expect(await openSubAgentView(ctx, createManager() as unknown as SubAgentManager, "run-1")).toBe("main");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("终端界面"), "info");
	});

	for (const mode of ["fullscreen", "regular"] as const) {
		it(`${mode}：默认跟随最新内容、输入发送并返回主会话`, async () => {
			const harness = createHarness(mode);
			const manager = createManager();
			const opened = openView(manager, harness);
			await waitOpened(opened);
			await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("历史-19"));
			let screen = screenOf(harness.tui);
			expect(screen).toContain("后端");
			expect(screen).toContain("Esc 返回 · Ctrl+R 切换");
			expect(screen).not.toContain("历史-0");
			expect(screen).not.toContain("跳到最新");

			manager.emitRecord({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "后续消息" }] } });
			await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("后续消息"));

			harness.terminal.send("补");
			harness.terminal.send("充");
			screen = screenOf(harness.tui);
			expect(screen).toContain("补充");
			harness.terminal.send("\r");
			await vi.waitFor(() => expect(manager.sendInput).toHaveBeenCalledWith("run-1", "补充"));
			expect(screenOf(harness.tui)).not.toContain("补充");

			harness.terminal.send("\x1b");
			await expect(opened.result).resolves.toBe("main");
			expect(screenOf(harness.tui)).toContain("主会话-29");
			expect(manager.listenerCount()).toBe(0);
		});
	}

	it("全屏：翻页暂停跟随并显示提示，Ctrl+F 与滚轮恢复", async () => {
		const harness = createHarness("fullscreen");
		const manager = createManager();
		const opened = openView(manager, harness);
		await waitOpened(opened);
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("历史-19"));

		harness.terminal.send("\x1b[5~");
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("跳到最新"));
		expect(screenOf(harness.tui)).not.toContain("历史-19");

		manager.emitRecord({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "暂停时追加" }] } });
		expect(screenOf(harness.tui)).not.toContain("暂停时追加");

		harness.terminal.send("\x06");
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("暂停时追加"));
		expect(screenOf(harness.tui)).not.toContain("跳到最新");

		harness.terminal.send("\x1b[<64;5;3M");
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("跳到最新"));
		for (let index = 0; index < 40; index++) harness.terminal.send("\x1b[<65;5;3M");
		await vi.waitFor(() => expect(screenOf(harness.tui)).not.toContain("跳到最新"));
	});

	for (const mode of ["fullscreen", "regular"] as const) {
		it(`${mode}：确认框弹出时视图让位，关闭后恢复草稿和滚动状态`, async () => {
			const harness = createHarness(mode);
			const manager = createManager();
			const opened = openView(manager, harness);
			await waitOpened(opened);
			await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("历史-19"));
			harness.terminal.send("\x1b[5~");
			await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("跳到最新"));
			harness.terminal.send("草");
			harness.terminal.send("稿");
			expect(screenOf(harness.tui)).toContain("草稿");

			let answered = false;
			const dialog = openDialog(harness.tui, (data) => {
				if (data === "y") answered = true;
				return true;
			});
			await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("[确认框]"));
			const covered = screenOf(harness.tui);
			expect(covered).not.toContain("草稿");
			expect(covered).not.toContain("Esc 返回 · Ctrl+R 切换");
			harness.terminal.send("y");
			expect(answered).toBe(true);
			dialog.handle.hide();
			await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("草稿"));
			const restored = screenOf(harness.tui);
			expect(restored).toContain("Esc 返回 · Ctrl+R 切换");
			expect(restored).toContain("跳到最新");
		});
	}

	it("Esc 与 Ctrl+R 始终可用（app.interrupt 设为 Ctrl+C）", async () => {
		const harness = createHarness("regular");
		const manager = createManager();
		const pickerOpened = openView(manager, harness);
		await waitOpened(pickerOpened);
		harness.terminal.send("\x12");
		await expect(pickerOpened.result).resolves.toBe("picker");

		const mainOpened = openView(manager, harness);
		await waitOpened(mainOpened);
		harness.terminal.send("\x1b");
		await expect(mainOpened.result).resolves.toBe("main");
	});

	it("Ctrl+C 运行中中止子会话，已结束后清空输入", async () => {
		const harness = createHarness("regular");
		const manager = createManager();
		const opened = openView(manager, harness);
		await waitOpened(opened);
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("历史-19"));
		harness.terminal.send("草");
		harness.terminal.send("稿");
		harness.terminal.send("\x03");
		await vi.waitFor(() => expect(manager.abortRun).toHaveBeenCalledWith("run-1"));
		expect(screenOf(harness.tui)).toContain("草稿");

		manager.setRun({ status: "completed", endedAt: Date.now() });
		harness.terminal.send("\x03");
		await vi.waitFor(() => expect(screenOf(harness.tui)).not.toContain("草稿"));
		expect(manager.abortRun).toHaveBeenCalledTimes(1);
	});

	it("Ctrl+T 只切换思考显示，Ctrl+O 只切换工具展开", async () => {
		const harness = createHarness("regular");
		const manager = createManager(thinkingMessages());
		const opened = openView(manager, harness, demoRegistry());
		await waitOpened(opened);
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("RESULT:ok"));
		expect(screenOf(harness.tui)).not.toContain("SECRET_THINKING");
		expect(screenOf(harness.tui)).not.toContain("RESULT:ok:EXP");

		harness.terminal.send("\x14");
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("SECRET_THINKING"));
		harness.terminal.send("\x0f");
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("RESULT:ok:EXP"));
	});

	it("排队消息随 queue_update 显示和清除", async () => {
		const harness = createHarness("regular");
		const manager = createManager(historyMessages(3));
		const opened = openView(manager, harness);
		await waitOpened(opened);
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("历史-2"));
		manager.emitRecord({ type: "queue_update", steering: ["先做 A"], followUp: ["再做 B"] });
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("Steering: 先做 A"));
		expect(screenOf(harness.tui)).toContain("Follow-up: 再做 B");
		manager.emitRecord({ type: "queue_update", steering: [], followUp: [] });
		await vi.waitFor(() => expect(screenOf(harness.tui)).not.toContain("Steering: 先做 A"));
	});

	it("压缩成功后重新加载历史", async () => {
		const harness = createHarness("regular");
		const manager = createManager([{ role: "user", content: [{ type: "text", text: "压缩前消息" }] }]);
		const opened = openView(manager, harness);
		await waitOpened(opened);
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("压缩前消息"));
		manager.setMessages([{ role: "user", content: [{ type: "text", text: "压缩后消息" }] }]);
		manager.emitRecord({ type: "compaction_end", reason: "threshold", result: { summary: "摘要" }, aborted: false });
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("压缩后消息"));
		expect(screenOf(harness.tui)).not.toContain("压缩前消息");
	});

	it("没有主聊天区时不依赖内部结构，视图照常工作", async () => {
		const harness = createHarness("regular", false);
		const manager = createManager(historyMessages(5));
		const opened = openView(manager, harness);
		await waitOpened(opened);
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("历史-4"));
		expect(screenOf(harness.tui)).toContain("Esc 返回 · Ctrl+R 切换");
	});

	it("识别到被扩展包装的主聊天区渲染时借用它渲染子会话内容", async () => {
		const harness = createHarness("regular");
		const chat = harness.chat!;
		let borrowed = 0;
		const baseRender = Container.prototype.render;
		(chat as unknown as { render(this: Container, width: number): readonly string[] }).render = function renderWithHook(this: Container, width: number): readonly string[] {
			borrowed += 1;
			return baseRender.call(this, width);
		};
		const manager = createManager(historyMessages(5));
		const opened = openView(manager, harness);
		await waitOpened(opened);
		await vi.waitFor(() => expect(screenOf(harness.tui)).toContain("历史-4"));
		expect(borrowed).toBeGreaterThan(0);
	});
});
