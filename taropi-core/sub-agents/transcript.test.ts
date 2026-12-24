import { getMarkdownTheme, initTheme, type Theme, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { RenderRegistry } from "./render-registry.ts";
import { SubAgentTranscript, type TranscriptOptions } from "./transcript.ts";

const fakeTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	getThinkingBorderColor: () => (text: string) => text,
} as unknown as Theme;

const demoRenderers = {
	renderCall: (args: unknown) => new Text(`CALL:${JSON.stringify(args)}`, 0, 0),
	renderResult: (result: { content: Array<{ text?: string }> }, options: { isPartial?: boolean; expanded?: boolean }) => new Text(
		`${options.isPartial ? "PARTIAL" : "RESULT"}:${result.content.map((part) => part.text ?? "").join("")}${options.expanded ? ":EXP" : ""}`,
		0,
		0,
	),
} as unknown as ToolRenderers;

function createTranscript(messages: unknown[] = [], overrides: Partial<TranscriptOptions> = {}) {
	const registry = new RenderRegistry();
	registry.addToolRenderer((name, next) => (name === "demo" ? demoRenderers : next()));
	if (overrides.getMessageRenderer === undefined) {
		registry.addMessageRenderer("taropi-demo", (message) => new Text(`CUSTOM:${String(message.content)}`, 0, 0));
	}
	const options: TranscriptOptions = {
		tui: { terminal: { columns: 80, rows: 24 }, requestRender: () => undefined } as never,
		theme: fakeTheme,
		cwd: "/tmp",
		outputPad: 1,
		showImages: false,
		imageWidthCells: 60,
		hideThinkingBlock: true,
		expanded: false,
		markdownTheme: getMarkdownTheme(),
		markdownTransformers: [],
		resolveToolRenderers: (toolName) => registry.resolveToolRenderers(toolName, "/tmp"),
		getMessageRenderer: (customType) => registry.getMessageRenderer(customType),
		...overrides,
	};
	const transcript = new SubAgentTranscript(options);
	transcript.reset(messages);
	const render = () => stripTerminalSequences(transcript.container.render(80).join("\n"));
	return { transcript, render };
}

beforeAll(() => {
	initTheme("dark", false);
});

describe("子会话消息转换", () => {
	it("历史消息合并工具调用与结果，并按设置显示或隐藏思考内容", () => {
		const { transcript, render } = createTranscript([
			{ role: "user", content: [{ type: "text", text: "任务" }] },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "SECRET_THINKING" },
					{ type: "text", text: "已有输出" },
					{ type: "toolCall", id: "c1", name: "demo", arguments: { x: 1 } },
				],
				stopReason: "stop",
			},
			{ role: "toolResult", toolCallId: "c1", toolName: "demo", content: [{ type: "text", text: "ok" }], isError: false },
		]);
		const text = render();
		expect(text).toContain("任务");
		expect(text).toContain("已有输出");
		expect(text).toContain('CALL:{"x":1}');
		expect(text).toContain("RESULT:ok");
		expect(text.match(/CALL:/g)).toHaveLength(1);
		expect(text).not.toContain("SECRET_THINKING");

		transcript.setHideThinkingBlock(false);
		expect(render()).toContain("SECRET_THINKING");
		transcript.setHideThinkingBlock(true);
		expect(render()).not.toContain("SECRET_THINKING");
	});

	it("运行中的工具读取 partialResult，结束时替换为最终结果", () => {
		const { transcript, render } = createTranscript();
		transcript.applyLive({ type: "tool_execution_start", toolCallId: "t1", toolName: "demo", args: { x: 2 } });
		expect(render()).toContain('CALL:{"x":2}');
		transcript.applyLive({
			type: "tool_execution_update", toolCallId: "t1", toolName: "demo", args: { x: 2 },
			partialResult: { content: [{ type: "text", text: "半截" }] },
		});
		expect(render()).toContain("PARTIAL:半截");
		transcript.applyLive({
			type: "tool_execution_end", toolCallId: "t1", toolName: "demo",
			result: { content: [{ type: "text", text: "完成" }] }, isError: false,
		});
		const text = render();
		expect(text).toContain("RESULT:完成");
		expect(text).not.toContain("半截");
	});

	it("流式文本与工具调用先于执行事件出现，message_end 用权威消息替换", () => {
		const { transcript, render } = createTranscript();
		transcript.applyLive({ type: "message_start", message: { role: "assistant", content: [] } });
		transcript.applyLive({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "流式" },
		});
		expect(render()).toContain("流式");
		transcript.applyLive({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "c9", toolName: "demo" },
		});
		transcript.applyLive({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: '{"x":' },
		});
		transcript.applyLive({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: "7}" },
		});
		expect(render()).toContain('CALL:{"x":7}');
		transcript.applyLive({ type: "tool_execution_start", toolCallId: "c9", toolName: "demo", args: { x: 7 } });
		transcript.applyLive({
			type: "tool_execution_end", toolCallId: "c9", toolName: "demo",
			result: { content: [{ type: "text", text: "Done" }] }, isError: false,
		});
		expect(render()).toContain("RESULT:Done");
		transcript.applyLive({
			type: "message_end",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "最终" },
					{ type: "toolCall", id: "c9", name: "demo", arguments: { x: 7 } },
				],
				stopReason: "stop",
			},
		});
		const text = render();
		expect(text).toContain("最终");
		expect(text).toContain("RESULT:Done");
	});

	it("中途进入时先显示追加内容，完成后补全权威消息", () => {
		const { transcript, render } = createTranscript();
		transcript.applyLive({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "后半段" },
		});
		expect(render()).toContain("后半段");
		transcript.applyLive({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "完整最终" }], stopReason: "stop" },
		});
		const text = render();
		expect(text).toContain("完整最终");
		expect(text).not.toContain("后半段");
	});

	it("显示可见自定义消息，跳过不可见消息", () => {
		const { transcript, render } = createTranscript();
		transcript.applyLive({
			type: "entry_appended",
			entry: { type: "custom_message", customType: "taropi-demo", content: "内容", display: true, timestamp: new Date().toISOString() },
		});
		expect(render()).toContain("CUSTOM:内容");
		transcript.applyLive({
			type: "entry_appended",
			entry: { type: "custom_message", customType: "taropi-demo", content: "隐藏", display: false, timestamp: new Date().toISOString() },
		});
		expect(render()).not.toContain("CUSTOM:隐藏");
	});

	it("压缩摘要按展开状态显示，工具展开开关影响渲染器", () => {
		const { transcript, render } = createTranscript([
			{ role: "compactionSummary", summary: "压缩摘要内容", tokensBefore: 100, timestamp: Date.now() },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "c2", name: "demo", arguments: { y: 1 } }],
				stopReason: "stop",
			},
			{ role: "toolResult", toolCallId: "c2", toolName: "demo", content: [{ type: "text", text: "值" }], isError: false },
		]);
		transcript.setExpanded(true);
		const text = render();
		expect(text).toContain("压缩摘要内容");
		expect(text).toContain("RESULT:值:EXP");
		transcript.setExpanded(false);
		expect(render()).toContain("RESULT:值");
	});
});
