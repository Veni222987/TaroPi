import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent, getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import { Key, Text, matchesKey, truncateToWidth, type Component, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import { extractMessageText, extractLastAssistantText, type SubAgentManager, type SubAgentManagerEvent } from "./manager.ts";
import type { AgentRun, RpcSessionEvent } from "./types.ts";

export type SubAgentViewResult = "main" | "picker";

interface ViewEntry {
	key: string;
	component: Component;
}

type MutableContentBlock =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id?: string; name?: string; arguments?: unknown }
	| { type: string; [key: string]: unknown };

interface MutableAssistantMessage {
	role: "assistant";
	content: MutableContentBlock[];
	api?: string;
	provider?: string;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	timestamp?: number;
	usage?: unknown;
}

function emptyAssistantMessage(): MutableAssistantMessage {
	return { role: "assistant", content: [], stopReason: "pending", timestamp: Date.now() };
}

function cloneMessage(message: unknown): MutableAssistantMessage {
	const source = (typeof message === "object" && message !== null ? message : {}) as Record<string, unknown>;
	const content = Array.isArray(source.content)
		? source.content.map((part) => ({ ...(part as Record<string, unknown>) }) as MutableContentBlock)
		: [];
	return { ...source, role: "assistant", content } as MutableAssistantMessage;
}

class SubAgentView implements Component {
	private readonly entries: ViewEntry[] = [];
	private readonly toolEntries = new Map<string, ViewEntry>();
	private readonly buffered: RpcSessionEvent[] = [];
	private readonly unsubscribe: () => void;
	private currentAssistant?: { entry: ViewEntry; message: MutableAssistantMessage };
	private loading = true;
	private disposed = false;
	private autoFollow = true;
	private scrollOffset = 0;
	private input = "";
	private cachedWidth?: number;
	private cachedVersion = -1;
	private cachedBody?: string[];
	private version = 0;
	private readonly timer: ReturnType<typeof setInterval>;
	private sequence = 0;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly keybindings: KeybindingsManager,
		private readonly manager: SubAgentManager,
		private readonly runId: string,
		private readonly done: (result: SubAgentViewResult) => void,
	) {
		this.unsubscribe = manager.subscribe((event) => this.onManagerEvent(event));
		this.timer = setInterval(() => this.requestRender(), 1000);
		this.timer.unref?.();
		void this.loadHistory();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		clearInterval(this.timer);
		this.unsubscribe();
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedVersion = -1;
		this.cachedBody = undefined;
	}

	handleInput(data: string): void {
		if (matchesKey(data, Key.escape)) {
			this.done("main");
			return;
		}
		if (matchesKey(data, Key.ctrl("r"))) {
			this.done("picker");
			return;
		}
		if (matchesKey(data, Key.ctrl("c"))) {
			if (this.run() && (this.run()!.status === "running" || this.run()!.status === "waiting")) {
				void this.manager.abortRun(this.runId).catch(() => undefined);
			} else {
				this.input = "";
			}
			this.refresh();
			return;
		}
		if (matchesKey(data, Key.enter)) {
			const text = this.input.trim();
			if (!text) return;
			this.input = "";
			this.addUserEntry(text);
			this.autoFollow = true;
			void this.manager.sendInput(this.runId, text).catch((error: unknown) => {
				this.addSystemEntry(`发送失败：${error instanceof Error ? error.message : String(error)}`);
			});
			this.refresh();
			return;
		}
		if (matchesKey(data, Key.backspace)) {
			this.input = Array.from(this.input).slice(0, -1).join("");
			this.refresh();
			return;
		}
		if (matchesKey(data, Key.up)) {
			this.scrollOffset = Math.max(0, this.scrollOffset - 1);
			this.autoFollow = false;
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.down)) {
			this.scrollOffset++;
			this.autoFollow = false;
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.pageUp)) {
			this.scrollOffset = Math.max(0, this.scrollOffset - this.pageSize());
			this.autoFollow = false;
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.pageDown)) {
			this.scrollOffset += this.pageSize();
			this.autoFollow = false;
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.home)) {
			this.scrollOffset = 0;
			this.autoFollow = false;
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.end)) {
			this.autoFollow = true;
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.ctrl("f"))) {
			this.autoFollow = !this.autoFollow;
			this.requestRender();
			return;
		}
		if (!/[\x00-\x1f\x7f]/.test(data)) {
			this.input += data;
			this.refresh();
		}
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		const rows = this.rows();
		if (this.cachedWidth !== safeWidth || this.cachedVersion !== this.version || !this.cachedBody) {
			this.cachedWidth = safeWidth;
			this.cachedVersion = this.version;
			this.cachedBody = this.buildBody(safeWidth);
		}
		const header = this.buildHeader(safeWidth);
		const body = this.cachedBody;
		const footer = this.buildFooter(safeWidth, body.length);
		const pageSize = Math.max(4, rows - header.length - footer.length - 1);
		const maxOffset = Math.max(0, body.length - pageSize);
		if (this.autoFollow) this.scrollOffset = maxOffset;
		else this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxOffset));
		const visible = body.slice(this.scrollOffset, this.scrollOffset + pageSize);
		const lines = [...header, ...visible, ...footer];
		return lines.map((line) => truncateToWidth(line, safeWidth));
	}

	private run(): AgentRun | undefined {
		return this.manager.getRun(this.runId);
	}

	private rows(): number {
		return Math.max(10, (this.tui as unknown as { terminal?: { rows?: number } }).terminal?.rows ?? 24);
	}

	private pageSize(): number {
		return Math.max(4, this.rows() - 5);
	}

	private refresh(): void {
		this.version++;
		this.invalidate();
		this.requestRender();
	}

	private requestRender(): void {
		if (this.disposed) return;
		try { this.tui.requestRender(); } catch { /* 视图关闭后忽略。 */ }
	}

	private async loadHistory(): Promise<void> {
		const messages = await this.manager.getMessages(this.runId);
		if (this.disposed) return;
		for (const message of messages) this.addHistoryMessage(message);
		this.loading = false;
		for (const record of this.buffered.splice(0)) this.applyLive(record);
		this.refresh();
	}

	private addHistoryMessage(raw: unknown): void {
		if (typeof raw !== "object" || raw === null) return;
		const message = raw as { role?: unknown };
		if (message.role === "user") {
			const text = extractMessageText(raw);
			if (text.trim()) this.addUserEntry(text);
			return;
		}
		if (message.role === "assistant") {
			const assistant = cloneMessage(raw);
			this.entries.push({
				key: `assistant-${++this.sequence}`,
				component: new AssistantMessageComponent(assistant as never, true, getMarkdownTheme()),
			});
			return;
		}
		if (message.role === "toolResult") {
			const result = raw as { toolName?: unknown; isError?: unknown; content?: unknown };
			const output = extractMessageText(raw);
			const preview = output.replace(/\s+/g, " ").slice(0, 160);
			const marker = result.isError ? "✗" : "←";
			this.addSystemEntry(`${marker} ${typeof result.toolName === "string" ? result.toolName : "tool"}${preview ? ` ${preview}` : ""}`);
		}
	}

	private addUserEntry(text: string): void {
		this.entries.push({
			key: `user-${++this.sequence}`,
			component: new UserMessageComponent(text, getMarkdownTheme(), 1),
		});
		this.refresh();
	}

	private addSystemEntry(text: string): void {
		this.entries.push({
			key: `system-${++this.sequence}`,
			component: new Text(this.theme.fg("muted", text), 0, 0),
		});
		this.refresh();
	}

	private onManagerEvent(event: SubAgentManagerEvent): void {
		if (this.disposed) return;
		if (event.type === "state") {
			this.refresh();
			return;
		}
		if (event.runId !== this.runId) return;
		if (this.loading) {
			this.buffered.push(event.record);
			return;
		}
		this.applyLive(event.record);
	}

	private applyLive(record: RpcSessionEvent): void {
		const type = record.type;
		if (type === "message_start") {
			const message = record.message as { role?: unknown } | undefined;
			if (message?.role === "assistant") {
				const assistant = cloneMessage(record.message);
				const entry: ViewEntry = {
					key: `assistant-${++this.sequence}`,
					component: new AssistantMessageComponent(assistant as never, true, getMarkdownTheme()),
				};
				this.entries.push(entry);
				this.currentAssistant = { entry, message: assistant };
				this.refresh();
			}
		} else if (type === "message_update") {
			this.applyAssistantUpdate(record);
		} else if (type === "message_end") {
			const message = record.message as { role?: unknown } | undefined;
			if (message?.role === "assistant") {
				const assistant = cloneMessage(record.message);
				if (!this.currentAssistant) {
					this.entries.push({
						key: `assistant-${++this.sequence}`,
						component: new AssistantMessageComponent(assistant as never, true, getMarkdownTheme()),
					});
				} else {
					// 保持同一条目位置，用完成后的权威消息替换流式组件。
					this.currentAssistant.entry.component = new AssistantMessageComponent(assistant as never, true, getMarkdownTheme());
				}
				this.currentAssistant = undefined;
				this.refresh();
			}
		} else if (type === "tool_execution_start") {
			const toolCallId = typeof record.toolCallId === "string" ? record.toolCallId : `tool-${++this.sequence}`;
			const toolName = typeof record.toolName === "string" ? record.toolName : "tool";
			const args = record.args && typeof record.args === "object" ? record.args : {};
			const component = new ToolExecutionComponent(toolName, toolCallId, args, { showImages: false, outputPad: 0 }, undefined, this.tui, this.run()?.cwd ?? process.cwd());
			component.markExecutionStarted();
			const entry: ViewEntry = { key: `tool-${toolCallId}`, component };
			this.toolEntries.set(toolCallId, entry);
			this.entries.push(entry);
			this.refresh();
		} else if (type === "tool_execution_update" || type === "tool_execution_end") {
			const toolCallId = typeof record.toolCallId === "string" ? record.toolCallId : "";
			const entry = this.toolEntries.get(toolCallId);
			const component = entry?.component as ToolExecutionComponent | undefined;
			if (!component) return;
			if (record.args !== undefined) component.updateArgs(record.args);
			const result = record.result ?? {};
			const content = Array.isArray(result.content) ? result.content : [];
			component.updateResult({
				content: content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
				details: result.details,
				isError: Boolean(record.isError),
				...(typeof record.durationMs === "number" ? { durationMs: record.durationMs } : {}),
			}, type === "tool_execution_update");
			if (type === "tool_execution_end") component.setArgsComplete();
			this.refresh();
		}
	}

	private applyAssistantUpdate(record: RpcSessionEvent): void {
		const event = record.assistantMessageEvent;
		if (!event) return;
		if (!this.currentAssistant) {
			const message = emptyAssistantMessage();
			const entry: ViewEntry = {
				key: `assistant-${++this.sequence}`,
				component: new AssistantMessageComponent(message as never, true, getMarkdownTheme()),
			};
			this.entries.push(entry);
			this.currentAssistant = { entry, message };
		}
		const message = this.currentAssistant.message;
		const index = typeof event.contentIndex === "number" ? event.contentIndex : 0;
		const ensure = (type: string): MutableContentBlock => {
			let block = message.content[index];
			if (!block || (block.type !== type && type === "text" && block.type !== "text")) {
				block = type === "text" ? { type: "text", text: "" } : type === "thinking" ? { type: "thinking", thinking: "" } : { type, id: event.id, name: event.toolName };
				message.content[index] = block;
			}
			return block;
		};
		try {
			switch (event.type) {
				case "text_start": ensure("text"); break;
				case "text_delta": {
					const block = ensure("text") as { type: "text"; text: string };
					block.text += event.delta ?? "";
					break;
				}
				case "text_end": {
					const block = ensure("text") as { type: "text"; text: string };
					block.text = event.content ?? block.text;
					break;
				}
				case "thinking_start": ensure("thinking"); break;
				case "thinking_delta": {
					const block = ensure("thinking") as { type: "thinking"; thinking: string };
					block.thinking += event.delta ?? "";
					break;
				}
				case "thinking_end": {
					const block = ensure("thinking") as { type: "thinking"; thinking: string };
					block.thinking = event.content ?? block.thinking;
					break;
				}
				case "toolcall_start": {
					message.content[index] = { type: "toolCall", id: event.id, name: event.toolName, arguments: {} };
					break;
				}
				case "toolcall_end": {
					if (event.toolCall && typeof event.toolCall === "object") message.content[index] = { ...(event.toolCall as Record<string, unknown>), type: "toolCall" };
					break;
				}
				default: break;
			}
			(this.currentAssistant.entry.component as AssistantMessageComponent).updateContent(message as never, true);
			this.refresh();
		} catch {
			// 流式重建异常不阻断视图。
		}
	}

	private buildHeader(width: number): string[] {
		const run = this.run();
		if (!run) return [truncateToWidth(this.theme.fg("error", "子会话已不存在"), width)];
		const status = run.status === "running" ? "运行中" : run.status === "waiting" ? "等待确认" : run.status === "completed" ? "已完成" : run.status === "interrupted" ? "已中止" : "失败";
		const color = run.status === "completed" ? "success" : run.status === "failed" ? "error" : run.status === "waiting" ? "warning" : "accent";
		const elapsed = formatElapsed(run.startedAt, run.endedAt ?? Date.now());
		const lines = [
			`${this.theme.bold("◆ 子会话")} ${this.theme.fg("accent", run.name)} ${this.theme.fg(color, status)} ${this.theme.fg("dim", `${run.cwd} · ${elapsed}`)}`,
			this.theme.fg("dim", `${run.currentTool ? `工具：${run.currentTool} · ` : ""}Esc 回主会话 · Ctrl+R 切换 · ↑↓/PgUp/PgDn 滚动 · Ctrl+C 中止`),
		];
		if (this.manager.hasPendingDialog()) {
			lines.push(this.theme.fg("warning", "⚠ 主会话有待处理确认，按 Esc 返回处理"));
		}
		return lines.map((line) => truncateToWidth(line, width));
	}

	private buildBody(width: number): string[] {
		const lines: string[] = [];
		for (const entry of this.entries) {
			try {
				for (const line of entry.component.render(width)) lines.push(line);
			} catch {
				// 单个组件渲染错误不影响其余内容。
			}
		}
		if (lines.length === 0) lines.push(this.theme.fg("dim", this.loading ? "加载子会话历史…" : "等待子会话输出…"));
		return lines;
	}

	private buildFooter(width: number, bodyLength: number): string[] {
		const run = this.run();
		const active = run?.status === "running" || run?.status === "waiting";
		const prompt = active ? "运行中发送为 steer（Ctrl+C 中止）" : "已结束，发送将重新拉起该会话继续对话";
		const inputLine = `${this.theme.fg("accent", ">")} ${this.input}${this.theme.fg("dim", "▌")}`;
		const position = bodyLength > 0 ? ` · ${Math.min(bodyLength, this.scrollOffset + 1)}/${bodyLength}` : "";
		const help = this.theme.fg("dim", `${prompt} · Enter 发送 · Ctrl+F ${this.autoFollow ? "跟随" : "暂停"}${position}`);
		return [truncateToWidth(inputLine, width), truncateToWidth(help, width)];
	}
}

function formatElapsed(startedAt: number, endedAt: number): string {
	const seconds = Math.max(0, Math.floor((endedAt - startedAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// openSubAgentView 打开子会话全屏实时视图；返回 main 表示回主会话，picker 表示请求再次打开选择器。
export async function openSubAgentView(ctx: ExtensionContext, manager: SubAgentManager, runId: string): Promise<SubAgentViewResult> {
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		ctx.ui.notify("实时视图需要在 Pi 终端界面中打开", "info");
		return "main";
	}
	return ctx.ui.custom<SubAgentViewResult>((tui, theme, keybindings, done) => {
		return new SubAgentView(tui, theme, keybindings, manager, runId, done);
	}, {
		overlay: true,
		overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%", margin: 0 },
	});
}

export { extractLastAssistantText };
