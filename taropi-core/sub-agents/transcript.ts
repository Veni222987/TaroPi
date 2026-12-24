import {
	AssistantMessageComponent,
	BashExecutionComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
	type MarkdownTransformer,
	type MessageRenderer,
	type Theme,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, type MarkdownTheme, type TUI } from "@earendil-works/pi-tui";
import type { RpcSessionEvent } from "./types.ts";

type MutableContentBlock =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id?: string; name?: string; arguments?: unknown; partialArgs?: string }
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

type Expandable = { setExpanded(expanded: boolean): void };

export interface TranscriptOptions {
	tui: TUI;
	theme: Theme;
	cwd: string;
	outputPad: number;
	showImages: boolean;
	imageWidthCells: number;
	hideThinkingBlock: boolean;
	expanded: boolean;
	markdownTheme: MarkdownTheme;
	markdownTransformers: readonly MarkdownTransformer[];
	resolveToolRenderers(toolName: string): ToolRenderers | undefined;
	getMessageRenderer?(customType: string): MessageRenderer | undefined;
	hiddenThinkingLabel?: string;
}

function emptyAssistantMessage(): MutableAssistantMessage {
	return { role: "assistant", content: [], stopReason: "pending", timestamp: Date.now() };
}

function cloneAssistantMessage(message: unknown): MutableAssistantMessage {
	const source = (typeof message === "object" && message !== null ? message : {}) as Record<string, unknown>;
	const content = Array.isArray(source.content)
		? source.content.map((part) => ({ ...(part as Record<string, unknown>) }) as MutableContentBlock)
		: [];
	return { ...source, role: "assistant", content } as MutableAssistantMessage;
}

function userMessageText(message: unknown): string {
	if (typeof message !== "object" || message === null) return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text?: unknown } => (
			typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text"
		))
		.map((part) => (typeof part.text === "string" ? part.text : ""))
		.join("");
}

function resultContent(raw: unknown): { content: unknown[]; details?: unknown; isError?: boolean; durationMs?: number } {
	if (typeof raw !== "object" || raw === null) return { content: [] };
	const source = raw as { content?: unknown; details?: unknown; isError?: unknown; durationMs?: unknown };
	return {
		content: Array.isArray(source.content) ? source.content : [],
		details: source.details,
		...(typeof source.isError === "boolean" ? { isError: source.isError } : {}),
		...(typeof source.durationMs === "number" ? { durationMs: source.durationMs } : {}),
	};
}

function parsePartialArguments(text: string): unknown {
	if (!text.trim()) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		try {
			return JSON.parse(`${text}}`);
		} catch {
			return undefined;
		}
	}
}

// SubAgentTranscript 把子会话历史与实时 RPC 事件转换为 Pi 原生消息/工具组件。
export class SubAgentTranscript {
	readonly container = new Container();
	private readonly options: TranscriptOptions;
	private readonly assistantComponents: AssistantMessageComponent[] = [];
	private readonly toolComponents: ToolExecutionComponent[] = [];
	private readonly expandableComponents: Expandable[] = [];
	private readonly pendingTools = new Map<string, ToolExecutionComponent>();
	private readonly toolsByContentIndex = new Map<number, ToolExecutionComponent>();
	private streaming?: { component: AssistantMessageComponent; message: MutableAssistantMessage };
	private expanded: boolean;
	private hideThinkingBlock: boolean;

	constructor(options: TranscriptOptions) {
		this.options = options;
		this.expanded = options.expanded;
		this.hideThinkingBlock = options.hideThinkingBlock;
	}

	invalidate(): void {
		this.container.invalidate();
	}

	reset(messages: readonly unknown[]): void {
		this.container.clear();
		this.container.invalidate();
		this.assistantComponents.length = 0;
		this.toolComponents.length = 0;
		this.expandableComponents.length = 0;
		this.pendingTools.clear();
		this.toolsByContentIndex.clear();
		this.streaming = undefined;
		for (const message of messages) this.addHistoryMessage(message);
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		for (const component of this.toolComponents) component.setExpanded(expanded);
		for (const component of this.expandableComponents) component.setExpanded(expanded);
	}

	setHideThinkingBlock(hide: boolean): void {
		this.hideThinkingBlock = hide;
		for (const component of this.assistantComponents) component.setHideThinkingBlock(hide);
	}

	addNotice(text: string, color: "error" | "dim" = "dim"): void {
		if (this.container.children.length > 0) this.container.addChild(new Spacer(1));
		this.container.addChild(new Text(this.options.theme.fg(color, text), this.options.outputPad, 0));
	}

	addHistoryMessage(raw: unknown): void {
		if (typeof raw !== "object" || raw === null) return;
		const message = raw as Record<string, unknown>;
		const role = message.role;
		if (role === "user") {
			this.addUserMessage(raw);
			return;
		}
		if (role === "assistant") {
			const assistant = cloneAssistantMessage(raw);
			const component = new AssistantMessageComponent(
				assistant as never, this.hideThinkingBlock, this.options.markdownTheme,
				this.options.hiddenThinkingLabel ?? "Thinking...", this.options.outputPad,
				this.options.markdownTransformers,
			);
			this.container.addChild(component);
			this.assistantComponents.push(component);
			for (const content of assistant.content) {
				if (content.type !== "toolCall") continue;
				const id = typeof content.id === "string" ? content.id : `tool-${this.toolComponents.length + 1}`;
				const name = typeof content.name === "string" ? content.name : "tool";
				const tool = this.createToolComponent(name, id, content.arguments ?? {});
				if (assistant.stopReason === "aborted" || assistant.stopReason === "error") {
					const errorMessage = assistant.stopReason === "aborted" ? "Operation aborted" : assistant.errorMessage || "Error";
					tool.updateResult({ content: [{ type: "text", text: errorMessage }], isError: true });
					this.pendingTools.delete(id);
				}
			}
			return;
		}
		if (role === "toolResult") {
			const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : "";
			const component = this.pendingTools.get(toolCallId);
			if (!component) return;
			const result = resultContent(raw);
			component.updateResult({ ...result, isError: Boolean(message.isError) } as never);
			this.pendingTools.delete(toolCallId);
			return;
		}
		if (role === "custom") {
			this.addCustomMessage(raw);
			return;
		}
		if (role === "compactionSummary" || role === "branchSummary") {
			this.container.addChild(new Spacer(1));
			const component = role === "compactionSummary"
				? new CompactionSummaryMessageComponent(raw as never, this.options.markdownTheme, this.options.outputPad, this.options.markdownTransformers)
				: new BranchSummaryMessageComponent(raw as never, this.options.markdownTheme, this.options.outputPad, this.options.markdownTransformers);
			component.setExpanded(this.expanded);
			this.container.addChild(component);
			this.expandableComponents.push(component);
			return;
		}
		if (role === "bashExecution") {
			const command = typeof message.command === "string" ? message.command : "";
			const component = new BashExecutionComponent(command, this.options.tui, Boolean(message.excludeFromContext), this.options.outputPad);
			if (typeof message.output === "string" && message.output) component.appendOutput(message.output);
			component.setComplete(
				typeof message.exitCode === "number" ? message.exitCode : undefined,
				Boolean(message.cancelled),
				message.truncated ? ({ truncated: true } as never) : undefined,
				typeof message.fullOutputPath === "string" ? message.fullOutputPath : undefined,
				typeof message.fullOutputError === "string" ? message.fullOutputError : undefined,
			);
			component.setExpanded(this.expanded);
			this.container.addChild(component);
			this.expandableComponents.push(component);
		}
	}

	// applyLive 处理子会话的实时 RPC 事件，顺序与主界面一致。
	applyLive(record: RpcSessionEvent): void {
		const type = record.type;
		if (type === "agent_start") {
			this.pendingTools.clear();
			this.toolsByContentIndex.clear();
			return;
		}
		if (type === "agent_end") {
			this.removeStreaming();
			this.pendingTools.clear();
			this.toolsByContentIndex.clear();
			return;
		}
		if (type === "message_start") {
			const message = record.message as { role?: unknown } | undefined;
			if (message?.role === "user") {
				this.addUserMessage(record.message);
			} else if (message?.role === "assistant") {
				this.startStreaming(record.message);
			} else if (message?.role === "custom") {
				this.addCustomMessage(record.message);
			}
			return;
		}
		if (type === "message_update") {
			this.applyAssistantUpdate(record);
			return;
		}
		if (type === "message_end") {
			const message = record.message as { role?: unknown } | undefined;
			if (message?.role === "assistant") this.finishAssistant(record.message);
			return;
		}
		if (type === "tool_execution_start") {
			if (typeof record.parentToolCallId === "string") return;
			const id = typeof record.toolCallId === "string" ? record.toolCallId : `tool-${this.toolComponents.length + 1}`;
			const name = typeof record.toolName === "string" ? record.toolName : "tool";
			const component = this.ensureToolComponent(name, id, record.args ?? {});
			if (record.args !== undefined) component.updateArgs(record.args);
			component.markExecutionStarted();
			return;
		}
		if (type === "tool_execution_update") {
			const id = typeof record.toolCallId === "string" ? record.toolCallId : "";
			const component = this.pendingTools.get(id);
			if (!component) return;
			const partial = record.partialResult ?? record.result;
			if (typeof partial !== "object" || partial === null) return;
			const result = resultContent(partial);
			component.updateResult({ content: result.content, details: result.details, isError: false } as never, true);
			return;
		}
		if (type === "tool_execution_end") {
			const id = typeof record.toolCallId === "string" ? record.toolCallId : "";
			const component = this.pendingTools.get(id);
			if (!component) return;
			const result = resultContent(record.result ?? record.partialResult);
			component.updateResult({
				content: result.content,
				details: result.details,
				isError: Boolean(record.isError),
				...(typeof record.durationMs === "number" ? { durationMs: record.durationMs } : {}),
			} as never);
			this.pendingTools.delete(id);
			return;
		}
		if (type === "entry_appended") {
			const entry = record.entry;
			if (typeof entry !== "object" || entry === null) return;
			const value = entry as Record<string, unknown>;
			if (value.type !== "custom_message" || !value.display) return;
			const timestamp = typeof value.timestamp === "number"
				? value.timestamp
				: Date.parse(typeof value.timestamp === "string" ? value.timestamp : "") || Date.now();
			this.addCustomMessage({
				role: "custom",
				customType: value.customType,
				content: value.content ?? [],
				display: true,
				details: value.details,
				timestamp,
			});
		}
	}

	private addUserMessage(raw: unknown): void {
		const text = userMessageText(raw);
		if (!text.trim()) return;
		if (this.container.children.length > 0) this.container.addChild(new Spacer(1));
		const component = new UserMessageComponent(text, this.options.markdownTheme, this.options.outputPad, this.options.markdownTransformers);
		this.container.addChild(component);
	}

	private addCustomMessage(raw: unknown): void {
		if (typeof raw !== "object" || raw === null) return;
		const message = raw as { display?: unknown; customType?: unknown };
		if (message.display === false || typeof message.customType !== "string") return;
		const renderer = this.options.getMessageRenderer?.(message.customType);
		const component = new CustomMessageComponent(
			raw as never, renderer, this.options.markdownTheme, this.options.outputPad, this.options.markdownTransformers,
		);
		component.setExpanded(this.expanded);
		this.container.addChild(component);
		this.expandableComponents.push(component);
	}

	private createToolComponent(name: string, id: string, args: unknown): ToolExecutionComponent {
		const component = new ToolExecutionComponent(
			name, id, args ?? {},
			{
				showImages: this.options.showImages,
				imageWidthCells: this.options.imageWidthCells,
				outputPad: this.options.outputPad,
			},
			this.options.resolveToolRenderers(name),
			this.options.tui,
			this.options.cwd,
		);
		component.setExpanded(this.expanded);
		this.container.addChild(component);
		this.toolComponents.push(component);
		this.pendingTools.set(id, component);
		return component;
	}

	private ensureToolComponent(name: string, id: string, args: unknown): ToolExecutionComponent {
		return this.pendingTools.get(id) ?? this.createToolComponent(name, id, args);
	}

	private startStreaming(raw: unknown): void {
		const message = cloneAssistantMessage(raw);
		const component = new AssistantMessageComponent(
			undefined, this.hideThinkingBlock, this.options.markdownTheme,
			this.options.hiddenThinkingLabel ?? "Thinking...", this.options.outputPad,
			this.options.markdownTransformers,
		);
		component.updateContent(message as never, true);
		this.container.addChild(component);
		this.assistantComponents.push(component);
		this.streaming = { component, message };
	}

	private removeStreaming(): void {
		if (!this.streaming) return;
		this.container.removeChild(this.streaming.component);
		const index = this.assistantComponents.indexOf(this.streaming.component);
		if (index >= 0) this.assistantComponents.splice(index, 1);
		this.streaming = undefined;
	}

	private applyAssistantUpdate(record: RpcSessionEvent): void {
		const event = record.assistantMessageEvent;
		if (!event || typeof event !== "object") return;
		if (!this.streaming) {
			this.startStreaming(emptyAssistantMessage());
		}
		const streaming = this.streaming!;
		const message = streaming.message;
		const index = typeof event.contentIndex === "number" ? event.contentIndex : 0;
		const ensure = (type: "text" | "thinking" | "toolCall"): MutableContentBlock => {
			let block = message.content[index];
			if (!block || (type === "text" && block.type !== "text") || (type === "thinking" && block.type !== "thinking") || (type === "toolCall" && block.type !== "toolCall")) {
				block = type === "toolCall"
					? { type, id: event.id, name: event.toolName, arguments: {}, partialArgs: "" }
					: type === "text" ? { type, text: "" } : { type, thinking: "" };
				message.content[index] = block;
			}
			return block;
		};
		try {
			switch (event.type) {
				case "text_start":
					ensure("text");
					break;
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
				case "thinking_start":
					ensure("thinking");
					break;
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
					const block = ensure("toolCall") as { type: "toolCall"; id?: string; name?: string; arguments?: unknown; partialArgs?: string };
					block.id = event.id;
					block.name = event.toolName;
					block.arguments = {};
					block.partialArgs = "";
					message.content[index] = block;
					const id = typeof event.id === "string" ? event.id : `tool-${this.toolComponents.length + 1}`;
					if (!this.pendingTools.has(id)) {
						const component = this.createToolComponent(event.toolName ?? "tool", id, {});
						this.toolsByContentIndex.set(index, component);
					}
					break;
				}
				case "toolcall_delta": {
					const block = ensure("toolCall") as { type: "toolCall"; partialArgs?: string; arguments?: unknown };
					block.partialArgs = (block.partialArgs ?? "") + (event.delta ?? "");
					const parsed = parsePartialArguments(block.partialArgs);
					if (parsed !== undefined) {
						block.arguments = parsed;
						const component = this.toolsByContentIndex.get(index);
						component?.updateArgs(parsed);
					}
					break;
				}
				case "toolcall_end": {
					const call = (event.toolCall && typeof event.toolCall === "object"
						? event.toolCall
						: { id: event.id, name: event.toolName, arguments: {} }) as { id?: unknown; name?: unknown; arguments?: unknown };
					const id = typeof call.id === "string" ? call.id : `tool-${this.toolComponents.length + 1}`;
					const name = typeof call.name === "string" ? call.name : (event.toolName ?? "tool");
					message.content[index] = { type: "toolCall", id, name, arguments: call.arguments ?? {} };
					const component = this.toolsByContentIndex.get(index) ?? this.ensureToolComponent(name, id, call.arguments ?? {});
					component.updateArgs(call.arguments ?? {});
					this.toolsByContentIndex.set(index, component);
					break;
				}
				default:
					break;
			}
			streaming.component.updateContent(message as never, true);
		} catch {
			// 流式重建异常不阻断视图。
		}
	}

	private finishAssistant(raw: unknown): void {
		const message = cloneAssistantMessage(raw);
		if (this.streaming) {
			this.streaming.component.updateContent(message as never, false);
			this.streaming = undefined;
		} else {
			// 中途进入或未收到 message_start：用完成后的权威消息补一条。
			const component = new AssistantMessageComponent(
				message as never, this.hideThinkingBlock, this.options.markdownTheme,
				this.options.hiddenThinkingLabel ?? "Thinking...", this.options.outputPad,
				this.options.markdownTransformers,
			);
			this.container.addChild(component);
			this.assistantComponents.push(component);
		}
		if (message.stopReason === "aborted" || message.stopReason === "error") {
			const errorMessage = message.stopReason === "aborted"
				? "Operation aborted"
				: (message.errorMessage || "Error");
			for (const component of this.pendingTools.values()) {
				component.updateResult({ content: [{ type: "text", text: errorMessage }], isError: true });
			}
			this.pendingTools.clear();
		} else {
			for (const component of this.pendingTools.values()) component.setArgsComplete();
		}
		this.toolsByContentIndex.clear();
	}
}
