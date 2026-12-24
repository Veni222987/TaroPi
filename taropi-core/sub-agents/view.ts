import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	SettingsManager,
	getAgentDir,
	getMarkdownTheme,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	ScrollView,
	Spacer,
	TruncatedText,
	compositeTuiLine,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
	type MarkdownTheme,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { SubAgentManager, SubAgentManagerEvent } from "./manager.ts";
import { SubAgentEditor, type SubAgentEditorHeader } from "./editor.ts";
import { RenderRegistry } from "./render-registry.ts";
import { SubAgentTranscript } from "./transcript.ts";
import type { AgentRun, RpcSessionEvent } from "./types.ts";

export type SubAgentViewResult = "main" | "picker";

export interface SubAgentViewSettings {
	hideThinkingBlock: boolean;
	outputPad: number;
	editorPaddingX: number;
	autocompleteMaxVisible: number;
	showImages: boolean;
	imageWidthCells: number;
	codeBlockIndent: string;
	showLinkUrls: boolean;
}

const DEFAULT_VIEW_SETTINGS: SubAgentViewSettings = {
	hideThinkingBlock: false,
	outputPad: 1,
	editorPaddingX: 1,
	autocompleteMaxVisible: 5,
	showImages: false,
	imageWidthCells: 60,
	codeBlockIndent: "  ",
	showLinkUrls: false,
};

export interface SubAgentViewOptions {
	registry?: RenderRegistry;
	cwd?: string;
	projectTrusted?: boolean;
	toolsExpanded?: boolean;
	settings?: SubAgentViewSettings;
}

const PAGE_SCROLL_OVERLAP = 4;
const JUMP_TO_LATEST_LABEL = " ↓ 跳到最新 · Ctrl+F ";

function loadViewSettings(cwd: string, projectTrusted: boolean): SubAgentViewSettings {
	try {
		const manager = SettingsManager.create(cwd, getAgentDir(), { projectTrusted });
		return {
			hideThinkingBlock: manager.getHideThinkingBlock(),
			outputPad: manager.getOutputPad(),
			editorPaddingX: manager.getEditorPaddingX(),
			autocompleteMaxVisible: manager.getAutocompleteMaxVisible(),
			showImages: manager.getShowImages(),
			imageWidthCells: manager.getImageWidthCells(),
			codeBlockIndent: manager.getCodeBlockIndent(),
			showLinkUrls: manager.getShowLinkUrls(),
		};
	} catch {
		return { ...DEFAULT_VIEW_SETTINGS };
	}
}

function resolveLinkUrl(href: string, cwd: string): string | undefined {
	if (/^(https?|mailto|file):/i.test(href)) return href;
	const filePath = href.replace(/(:\d+(:\d+)?|#L\d+(-L?\d+)?)$/, "");
	if (!filePath) return undefined;
	const absolute = filePath.startsWith("~")
		? path.join(os.homedir(), filePath.slice(1))
		: path.resolve(cwd, filePath);
	return existsSync(absolute) ? pathToFileURL(absolute).href : undefined;
}

function buildMarkdownTheme(cwd: string, settings: SubAgentViewSettings): MarkdownTheme {
	return {
		...getMarkdownTheme(),
		codeBlockIndent: settings.codeBlockIndent,
		resolveLink: (href) => resolveLinkUrl(href, cwd),
		showLinkUrls: settings.showLinkUrls,
	};
}

function statusLabel(status: AgentRun["status"]): { text: string; color: ThemeColor } {
	switch (status) {
		case "running": return { text: "运行中", color: "accent" };
		case "waiting": return { text: "等待确认", color: "warning" };
		case "completed": return { text: "已完成", color: "success" };
		case "interrupted": return { text: "已中止", color: "warning" };
		default: return { text: "失败", color: "error" };
	}
}

function formatElapsed(startedAt: number, endedAt: number): string {
	const seconds = Math.max(0, Math.floor((endedAt - startedAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// findMainChatRender 识别被扩展（compact-tools 分组/静默）包装过的主聊天区渲染函数；
// 找不到时返回 undefined，子会话视图退回普通渲染。
function findMainChatRender(tui: TUI): ((container: Container, width: number) => readonly string[]) | undefined {
	try {
		const children = (tui as unknown as { children?: unknown }).children;
		const document = Array.isArray(children) ? children[0] : undefined;
		const documentChildren = (document as { children?: unknown } | undefined)?.children;
		const chat = Array.isArray(documentChildren) ? documentChildren[documentChildren.length - 1] : undefined;
		if (typeof chat !== "object" || chat === null) return undefined;
		const candidate = chat as { children?: unknown; render?: unknown };
		if (!Array.isArray(candidate.children) || typeof candidate.render !== "function") return undefined;
		if (!Object.hasOwn(candidate, "render")) return undefined;
		const render = candidate.render as (this: unknown, width: number) => readonly string[];
		return (container, width) => render.call(container, width);
	} catch {
		return undefined;
	}
}

export class SubAgentView implements Component, Focusable {
	focused = false;
	private readonly tuiRef: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly manager: SubAgentManager;
	private readonly runId: string;
	private readonly done: (result: SubAgentViewResult) => void;
	private readonly editor: SubAgentEditor;
	private readonly transcript: SubAgentTranscript;
	private readonly scrollView: ScrollView;
	private readonly pending = new Container();
	private readonly unsubscribe: () => void;
	private readonly timer: ReturnType<typeof setInterval>;
	private readonly buffered: RpcSessionEvent[] = [];
	private loading = true;
	private reloading = false;
	private disposed = false;
	private showThinking: boolean;
	private toolsExpanded: boolean;
	private lastViewportHeight = 10;

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		manager: SubAgentManager,
		runId: string,
		done: (result: SubAgentViewResult) => void,
		options: SubAgentViewOptions = {},
	) {
		this.tuiRef = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.manager = manager;
		this.runId = runId;
		this.done = done;
		const cwd = options.cwd ?? process.cwd();
		const settings = options.settings ?? loadViewSettings(cwd, options.projectTrusted ?? true);
		this.showThinking = !settings.hideThinkingBlock;
		this.toolsExpanded = options.toolsExpanded ?? false;
		const registry = options.registry ?? new RenderRegistry();
		const run = manager.getRun(runId);
		const runCwd = run?.cwd ?? cwd;
		this.transcript = new SubAgentTranscript({
			tui,
			theme,
			cwd: runCwd,
			outputPad: settings.outputPad,
			showImages: settings.showImages,
			imageWidthCells: settings.imageWidthCells,
			hideThinkingBlock: settings.hideThinkingBlock,
			expanded: this.toolsExpanded,
			markdownTheme: buildMarkdownTheme(cwd, settings),
			markdownTransformers: registry.getMarkdownTransformers(),
			resolveToolRenderers: (toolName) => registry.resolveToolRenderers(toolName, runCwd),
			getMessageRenderer: (customType) => registry.getMessageRenderer(customType),
		});
		const container = this.transcript.container;
		const borrowRender = findMainChatRender(tui);
		if (borrowRender) {
			container.render = (width: number) => borrowRender(container, width);
		}
		this.scrollView = new ScrollView(container, { follow: "end" });
		this.editor = new SubAgentEditor(tui, {
			theme,
			keybindings,
			paddingX: settings.editorPaddingX,
			autocompleteMaxVisible: settings.autocompleteMaxVisible,
			getHeader: () => this.header(),
			actions: {
				submit: (text) => this.submit(text),
				escape: () => this.done("main"),
				switchView: () => this.done("picker"),
				jumpToLatest: () => {
					this.scrollView.scrollToEnd();
					this.requestRender();
				},
				interrupt: () => this.interrupt(),
				toggleTools: () => this.toggleTools(),
				toggleThinking: () => this.toggleThinking(),
			},
		});
		this.unsubscribe = manager.subscribe((event) => this.onManagerEvent(event));
		this.timer = setInterval(() => this.requestRender(), 1000);
		this.timer.unref?.();
		void this.loadThinkingLevel();
		void this.loadHistory();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		clearInterval(this.timer);
		this.unsubscribe();
	}

	invalidate(): void {
		this.editor.invalidate();
		this.transcript.invalidate();
		this.pending.invalidate();
	}

	handleInput(data: string): void {
		if (this.disposed) return;
		if (this.handleScrollKey(data)) return;
		this.editor.handleInput(data);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.disposed) return undefined;
		if (event.type === "wheel" && typeof event.wheelDelta === "number") {
			this.scrollView.scrollBy(event.wheelDelta);
			this.requestRender();
			return { handled: true };
		}
		return undefined;
	}

	render(width: number): readonly string[] {
		if (this.disposed || !this.focused) return [];
		const safeWidth = Math.max(1, Math.floor(width));
		const rows = this.terminalRows();
		this.editor.focused = true;
		const editorLines = this.editor.render(safeWidth);
		const pendingLines = this.pending.children.length > 0 ? this.pending.render(safeWidth) : [];
		const dockCandidate = [...pendingLines, ...editorLines];
		const maxDock = Math.max(1, rows - 1);
		const dock = dockCandidate.length > maxDock ? dockCandidate.slice(dockCandidate.length - maxDock) : dockCandidate;
		const viewportHeight = Math.max(1, rows - dock.length);
		this.lastViewportHeight = viewportHeight;

		const hasEntries = this.transcript.container.children.length > 0;
		const contentLines: readonly string[] = hasEntries
			? this.scrollView.render(safeWidth)
			: [truncateToWidth(this.theme.fg("dim", this.loading ? "加载子会话历史…" : "等待子会话输出…"), safeWidth)];
		this.scrollView.updateLayout(contentLines.length, viewportHeight, () => this.requestRender());
		const maxTop = Math.max(0, contentLines.length - viewportHeight);
		const top = Math.max(0, Math.min(this.scrollView.scrollTop, maxTop));
		const visible = contentLines.slice(top, top + viewportHeight);
		while (visible.length < viewportHeight) visible.push("");
		if (hasEntries && contentLines.length > viewportHeight && !this.scrollView.isFollowingEnd) {
			const styled = this.theme.bg("selectedBg", this.theme.fg("text", JUMP_TO_LATEST_LABEL));
			const labelWidth = visibleWidth(styled);
			if (labelWidth <= safeWidth) {
				const column = Math.max(0, Math.floor((safeWidth - labelWidth) / 2));
				const row = visible.length - 1;
				visible[row] = compositeTuiLine(visible[row] ?? "", styled, column, labelWidth, safeWidth);
			}
		}
		return [...visible, ...dock];
	}

	private terminalRows(): number {
		const terminal = (this.tuiRef as unknown as { terminal?: { rows?: number } }).terminal;
		const rows = typeof terminal?.rows === "number" && Number.isFinite(terminal.rows) ? terminal.rows : 24;
		return Math.max(1, Math.floor(rows));
	}


	private header(): SubAgentEditorHeader {
		const run = this.manager.getRun(this.runId);
		if (!run) return { name: "子会话已不存在", status: "未知", statusColor: "error", elapsed: "" };
		const status = statusLabel(run.status);
		return {
			name: run.name,
			status: status.text,
			statusColor: status.color,
			elapsed: formatElapsed(run.startedAt, run.endedAt ?? Date.now()),
		};
	}

	private submit(text: string): void {
		const trimmed = text.trim();
		if (!trimmed) return;
		this.editor.addToHistory(trimmed);
		this.scrollView.scrollToEnd();
		void this.manager.sendInput(this.runId, trimmed).catch((error: unknown) => {
			this.transcript.addNotice(`发送失败：${error instanceof Error ? error.message : String(error)}`, "error");
			this.requestRender();
		});
		this.requestRender();
	}

	private interrupt(): void {
		const run = this.manager.getRun(this.runId);
		if (run && (run.status === "running" || run.status === "waiting")) {
			void this.manager.abortRun(this.runId).catch(() => undefined);
		} else {
			this.editor.setText("");
		}
		this.requestRender();
	}

	private toggleTools(): void {
		this.toolsExpanded = !this.toolsExpanded;
		this.transcript.setExpanded(this.toolsExpanded);
		this.requestRender();
	}

	private toggleThinking(): void {
		this.showThinking = !this.showThinking;
		this.transcript.setHideThinkingBlock(!this.showThinking);
		this.requestRender();
	}

	private handleScrollKey(data: string): boolean {
		const keybindings = this.keybindings as unknown as { matches(input: string, action: string): boolean };
		const viewport = Math.max(1, this.lastViewportHeight);
		if (keybindings.matches(data, "tui.altScreen.pageUp")) {
			this.scrollView.scrollBy(-Math.max(1, viewport - PAGE_SCROLL_OVERLAP));
			this.requestRender();
			return true;
		}
		if (keybindings.matches(data, "tui.altScreen.pageDown")) {
			this.scrollView.scrollBy(Math.max(1, viewport - PAGE_SCROLL_OVERLAP));
			this.requestRender();
			return true;
		}
		if (keybindings.matches(data, "tui.altScreen.halfPageUp")) {
			this.scrollView.scrollBy(-Math.max(1, Math.floor(viewport / 2)));
			this.requestRender();
			return true;
		}
		if (keybindings.matches(data, "tui.altScreen.halfPageDown")) {
			this.scrollView.scrollBy(Math.max(1, Math.floor(viewport / 2)));
			this.requestRender();
			return true;
		}
		if (keybindings.matches(data, "tui.altScreen.lineUp")) {
			this.scrollView.scrollBy(-1);
			this.requestRender();
			return true;
		}
		if (keybindings.matches(data, "tui.altScreen.lineDown")) {
			this.scrollView.scrollBy(1);
			this.requestRender();
			return true;
		}
		if (keybindings.matches(data, "tui.altScreen.top")) {
			this.scrollView.scrollToStart();
			this.requestRender();
			return true;
		}
		if (keybindings.matches(data, "tui.altScreen.bottom")) {
			this.scrollView.scrollToEnd();
			this.requestRender();
			return true;
		}
		return false;
	}

	private requestRender(): void {
		if (this.disposed) return;
		try {
			this.tuiRef.requestRender();
		} catch {
			/* 视图关闭后忽略。 */
		}
	}

	private onManagerEvent(event: SubAgentManagerEvent): void {
		if (this.disposed) return;
		if (event.type === "state") {
			this.requestRender();
			return;
		}
		if (event.runId !== this.runId) return;
		if (this.loading) {
			this.buffered.push(event.record);
			return;
		}
		this.applyEvent(event.record);
		this.requestRender();
	}

	private applyEvent(record: RpcSessionEvent): void {
		const type = record.type;
		if (type === "queue_update") {
			this.updatePendingQueue(record);
			return;
		}
		if (type === "compaction_end") {
			if (!record.aborted && record.result !== undefined) void this.reloadHistory();
			return;
		}
		if (type === "thinking_level_changed") {
			if (typeof record.level === "string") this.editor.setThinkingLevel(record.level);
			return;
		}
		this.transcript.applyLive(record);
	}

	private updatePendingQueue(record: RpcSessionEvent): void {
		const read = (value: unknown): string[] => {
			if (!Array.isArray(value)) return [];
			const texts: string[] = [];
			for (const item of value) {
				if (typeof item === "string") {
					if (item) texts.push(item);
					continue;
				}
				if (typeof item === "object" && item !== null) {
					const entry = item as { text?: unknown; message?: unknown; content?: unknown };
					if (typeof entry.text === "string" && entry.text) texts.push(entry.text);
					else if (typeof entry.message === "string" && entry.message) texts.push(entry.message);
					else if (typeof entry.content === "string" && entry.content) texts.push(entry.content);
				}
			}
			return texts;
		};
		const steering = read(record.steering);
		const followUp = read(record.followUp);
		this.pending.clear();
		if (steering.length === 0 && followUp.length === 0) return;
		this.pending.addChild(new Spacer(1));
		for (const text of steering) this.pending.addChild(new TruncatedText(this.theme.fg("dim", `Steering: ${text}`), 1, 0));
		for (const text of followUp) this.pending.addChild(new TruncatedText(this.theme.fg("dim", `Follow-up: ${text}`), 1, 0));
	}

	private async loadHistory(): Promise<void> {
		try {
			const messages = await this.manager.getMessages(this.runId);
			if (this.disposed) return;
			this.transcript.reset(messages);
		} catch {
			if (this.disposed) return;
		}
		this.loading = false;
		for (const record of this.buffered.splice(0)) this.applyEvent(record);
		this.requestRender();
	}

	private async reloadHistory(): Promise<void> {
		if (this.reloading) return;
		this.reloading = true;
		try {
			const messages = await this.manager.getMessages(this.runId);
			if (this.disposed) return;
			this.transcript.reset(messages);
			this.requestRender();
		} catch {
			/* 重新加载失败保留当前内容。 */
		} finally {
			this.reloading = false;
		}
	}

	private async loadThinkingLevel(): Promise<void> {
		try {
			const getter = (this.manager as unknown as { getThinkingLevel?: (id: string) => Promise<string> }).getThinkingLevel;
			if (!getter) return;
			const level = await getter.call(this.manager, this.runId);
			if (!this.disposed && typeof level === "string") this.editor.setThinkingLevel(level);
		} catch {
			/* 读取失败使用默认边框色。 */
		}
	}
}

// openSubAgentView 打开子会话全屏实时视图；返回 main 表示回主会话，picker 表示请求再次打开选择器。
export async function openSubAgentView(
	ctx: ExtensionContext,
	manager: SubAgentManager,
	runId: string,
	options: SubAgentViewOptions = {},
): Promise<SubAgentViewResult> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		ctx.ui.notify("实时视图需要在 Pi 终端界面中打开", "info");
		return "main";
	}
	const viewOptions: SubAgentViewOptions = {
		registry: options.registry,
		cwd: options.cwd ?? ctx.cwd,
		projectTrusted: options.projectTrusted ?? (typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true),
		toolsExpanded: options.toolsExpanded ?? (typeof ctx.ui.getToolsExpanded === "function" ? ctx.ui.getToolsExpanded() === true : false),
		settings: options.settings,
	};
	return ctx.ui.custom<SubAgentViewResult>((tui, theme, keybindings, done) => {
		return new SubAgentView(tui, theme, keybindings, manager, runId, done, viewOptions);
	}, {
		overlay: true,
		overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%", margin: 0 },
	});
}

