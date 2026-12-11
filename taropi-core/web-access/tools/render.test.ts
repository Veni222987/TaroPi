import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFetchContentTool } from "./fetch-content.ts";
import { createGetSearchContentTool } from "./get-search-content.ts";
import { formatCompactChars, stopCompactIndicatorTimers, truncateSingleLine } from "./render.ts";
import { createSourceCheckTool } from "./source-check.ts";
import { createWebSearchTool } from "./web-search.ts";

const search = createWebSearchTool();
const fetchContent = createFetchContentTool();
const getContent = createGetSearchContentTool();
const sourceCheck = createSourceCheckTool();

function createTheme(extra: Record<string, unknown> = {}): Theme {
	const tones: Record<string, string> = {
		error: "\x1b[31m",
		success: "\x1b[32m",
		borderAccent: "\x1b[34m",
		border: "\x1b[90m",
		borderMuted: "\x1b[90m",
		toolTitle: "\x1b[36m",
		toolOutput: "\x1b[37m",
	};
	return {
		fg: (color: string, text: string) => `${tones[color] ?? ""}${text}\x1b[39m`,
		bold: (text: string) => text,
		...extra,
	} as unknown as Theme;
}

function context(overrides: Record<string, unknown> = {}) {
	return {
		args: {},
		toolCallId: "call-1",
		invalidate: vi.fn(),
		lastComponent: undefined,
		state: {},
		cwd: "/tmp",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		durationMs: 1240,
		outputPad: 1,
		keyText: () => "",
		keyHint: () => "",
		...overrides,
	} as any;
}

function visible(component: { render: (width: number) => string[] }, width = 120): string[] {
	return component.render(width).map((line) => stripTerminalSequences(line));
}

const theme = createTheme();

afterEach(() => {
	stopCompactIndicatorTimers();
	vi.useRealTimers();
});

describe("紧凑渲染辅助", () => {
	it("按字符数切换 chars、k 和 M", () => {
		expect(formatCompactChars(999)).toBe("999 chars");
		expect(formatCompactChars(12400)).toBe("12.4k chars");
		expect(formatCompactChars(1_500_000)).toBe("1.5M chars");
	});

	it("截断过长错误并压平换行", () => {
		const truncated = truncateSingleLine(`HTTP\n${"y".repeat(90)}`, 80);
		expect(truncated.endsWith("…")).toBe(true);
		expect([...truncated].length).toBe(80);
		expect(truncated).not.toContain("\n");
		expect(truncated.startsWith("HTTP ")).toBe(true);
	});
});

describe("web_search 紧凑渲染", () => {
	it("调用行只保留查询和 num，并在窄宽度续行", () => {
		expect(search.renderShell).toBe("self");
		const lines = visible(search.renderCall!({ queries: ["TKE 产品", "site:example TKE"], numResults: 4, provider: "exa", workflow: "auto-summary" }, theme, context()));
		expect(lines).toEqual([' ⦁ web_search "TKE 产品", "site:example TKE" (num=4)']);
		const hidden = visible(search.renderCall!({ query: "hello", provider: "brave" }, theme, context()));
		expect(hidden[0]).toBe(' ⦁ web_search "hello"');
		expect(hidden[0]).not.toContain("brave");
		expect(visible(search.renderCall!({}, theme, context()))[0]).toBe(" ⦁ web_search …");
		const wrapped = visible(search.renderCall!({ query: "q".repeat(80) }, theme, context()), 28);
		expect(wrapped.length).toBeGreaterThan(1);
		expect(wrapped[1]?.startsWith(" │ ")).toBe(true);
	});

	it("折叠态区分单查询、多查询、运行中和全失败", () => {
		const single = visible(search.renderResult!(
			{ content: [{ type: "text", text: "hidden body" }], details: { queryCount: 1, successfulQueries: 1, totalResults: 8 } },
			{ expanded: false, isPartial: false },
			theme,
			context(),
		));
		expect(single).toEqual([" └─ Done in 1.240s (8 results)"]);
		const multi = visible(search.renderResult!(
			{ content: [{ type: "text", text: "body" }], details: { queryCount: 2, successfulQueries: 2, totalResults: 1 } },
			{ expanded: false, isPartial: false },
			theme,
			context(),
		));
		expect(multi[0]).toContain("2/2 queries, 1 result");
		const running = visible(search.renderResult!(
			{ content: [{ type: "text", text: "Generating summary..." }], details: { phase: "generating-summary" } },
			{ expanded: false, isPartial: true },
			theme,
			context({ isPartial: true }),
		));
		expect(running).toEqual([" └─ Generating summary"]);
		const failed = visible(search.renderResult!(
			{ content: [{ type: "text", text: "Error" }], details: { queryCount: 2, successfulQueries: 0, totalResults: 0 } },
			{ expanded: false, isPartial: false },
			theme,
			context(),
		));
		expect(failed[0]).toContain("Failed in 1.240s (0/2 queries)");
	});

	it("业务失败会在绘制调用行时把指示点标红", () => {
		const state = {};
		const call = search.renderCall!({ query: "hello" }, theme, context({ state, toolCallId: "fail-search" }));
		search.renderResult!(
			{ content: [{ type: "text", text: "Error: provider down" }], details: { error: "provider down" } },
			{ expanded: false, isPartial: false },
			theme,
			context({ state, toolCallId: "fail-search", isError: false }),
		);
		expect(call.render(80)[0]).toContain("\x1b[31m⦁");
	});

	it("相同结果复用 lastComponent，展开或耗时变化时重建", () => {
		const state = {};
		const result = { content: [{ type: "text" as const, text: "body" }], details: { queryCount: 1, successfulQueries: 1, totalResults: 2 } };
		const options = { expanded: false, isPartial: false };
		const first = search.renderResult!(result, options, theme, context({ state, durationMs: 100 }));
		const second = search.renderResult!(result, options, theme, context({ state, durationMs: 100, lastComponent: first }));
		expect(second).toBe(first);
		const expanded = search.renderResult!(result, { expanded: true, isPartial: false }, theme, context({ state, durationMs: 100, lastComponent: first }));
		expect(expanded).not.toBe(first);
		expect(visible(expanded).some((line) => line.includes("body"))).toBe(true);
	});

	it("没有 durationMs 时用运行起点补算耗时，有真实耗时则优先", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		const state = {};
		search.renderCall!({ query: "hello" }, theme, context({ state, isPartial: true, durationMs: undefined, toolCallId: "timed" }));
		vi.setSystemTime(new Date("2026-01-01T00:00:01.240Z"));
		const fallback = visible(search.renderResult!(
			{ content: [{ type: "text", text: "ok" }], details: { queryCount: 1, successfulQueries: 1, totalResults: 1 } },
			{ expanded: false, isPartial: false },
			theme,
			context({ state, isPartial: false, durationMs: undefined, toolCallId: "timed" }),
		));
		expect(fallback[0]).toContain("Done in 1.240s (1 result)");
		const preferred = visible(search.renderResult!(
			{ content: [{ type: "text", text: "ok" }], details: { queryCount: 1, successfulQueries: 1, totalResults: 1 } },
			{ expanded: false, isPartial: false },
			theme,
			context({ state: {}, durationMs: 500 }),
		));
		expect(preferred[0]).toContain("Done in 0.500s");
		expect(preferred[0]).not.toContain("1.240s");
	});
});

describe("fetch_content 紧凑渲染", () => {
	it("调用行只拼接 URL", () => {
		const lines = visible(fetchContent.renderCall!({
			urls: ["https://a.example", "https://a.example"],
			url: "https://b.example",
			mode: "raw",
			proxy: "http://127.0.0.1:1",
			auth: true,
		}, theme, context()));
		expect(lines).toEqual([" ⦁ fetch_content https://a.example, https://b.example"]);
		expect(visible(fetchContent.renderCall!({}, theme, context()))[0]).toBe(" ⦁ fetch_content …");
	});

	it("折叠摘要使用字符数，展开后显示正文", () => {
		const collapsed = visible(fetchContent.renderResult!(
			{ content: [{ type: "text", text: "# Title\nbody" }], details: { urlCount: 1, successful: 1, totalChars: 12400 } },
			{ expanded: false, isPartial: false },
			theme,
			context({ durationMs: 412 }),
		));
		expect(collapsed).toEqual([" └─ Done in 0.412s (12.4k chars)"]);
		const expanded = visible(fetchContent.renderResult!(
			{ content: [{ type: "text", text: "# Title\nbody" }], details: { urlCount: 1, successful: 1, totalChars: 10, truncated: true } },
			{ expanded: true, isPartial: false },
			theme,
			context({ durationMs: 412 }),
		));
		expect(expanded.map((line) => line.trimEnd())).toEqual([
			" │ # Title",
			" │ body",
			" └─ Done in 0.412s (10 chars, truncated)",
		]);
		const many = visible(fetchContent.renderResult!(
			{ content: [{ type: "text", text: "list" }], details: { urlCount: 2, successful: 1, totalChars: 1_500_000 } },
			{ expanded: false, isPartial: false },
			theme,
			context(),
		));
		expect(many[0]).toContain("1/2 URLs, 1.5M chars");
	});

	it("抓取失败显示错误摘要并把指示点标红", () => {
		const state = {};
		const call = fetchContent.renderCall!({ url: "https://example.com/404" }, theme, context({ state, toolCallId: "fail-fetch" }));
		fetchContent.renderResult!(
			{ content: [{ type: "text", text: "Error: HTTP 404" }], details: { urlCount: 1, successful: 0, error: "HTTP 404" } },
			{ expanded: false, isPartial: false },
			theme,
			context({ state, durationMs: 318, isError: false, toolCallId: "fail-fetch" }),
		);
		expect(call.render(100)[0]).toContain("\x1b[31m⦁");
		const lines = visible(fetchContent.renderResult!(
			{ content: [{ type: "text", text: "Error: HTTP 404" }], details: { urlCount: 1, successful: 0, error: "HTTP 404" } },
			{ expanded: false, isPartial: false },
			theme,
			context({ state, durationMs: 318, toolCallId: "fail-fetch" }),
		));
		expect(lines[0]).toContain("Failed in 0.318s (HTTP 404)");
	});
});

describe("get_search_content 紧凑渲染", () => {
	it("调用行保留 responseId 和定位参数", () => {
		const lines = visible(getContent.renderCall!({
			responseId: "resp-1",
			query: "hello",
			queryIndex: 1,
			url: "https://a.example",
			urlIndex: 0,
			findText: ["marker", "other"],
			offset: 0,
			limit: 20,
			findMode: "fuzzy",
		}, theme, context()));
		expect(lines[0]).toBe(' ⦁ get_search_content resp-1 query="hello" query#1 url=https://a.example url#0 find="marker", "other" 0..20');
		expect(lines[0]).not.toContain("fuzzy");
	});

	it("查找显示命中数，分片显示字符数", () => {
		const found = visible(getContent.renderResult!(
			{ content: [{ type: "text", text: "hit" }], details: { matchCount: 1 } },
			{ expanded: false, isPartial: false },
			theme,
			context({ durationMs: 20 }),
		));
		expect(found[0]).toContain("Done in 0.020s (1 match)");
		const slice = visible(getContent.renderResult!(
			{ content: [{ type: "text", text: "slice" }], details: { returnedChars: 10, truncated: true } },
			{ expanded: false, isPartial: false },
			theme,
			context({ durationMs: 20 }),
		));
		expect(slice[0]).toContain("10 chars, truncated");
		const missing = visible(getContent.renderResult!(
			{ content: [{ type: "text", text: "missing" }], details: { error: "Not found" } },
			{ expanded: false, isPartial: false },
			theme,
			context({ durationMs: 20 }),
		));
		expect(missing[0]).toContain("Failed in 0.020s (Not found)");
	});
});

describe("source_check 紧凑渲染", () => {
	it("调用行只保留断言和 num", () => {
		const lines = visible(sourceCheck.renderCall!({ claim: "the sky is blue", numResults: 5, provider: "exa", fetchContent: true }, theme, context()));
		expect(lines).toEqual([' ⦁ source_check "the sky is blue" (num=5)']);
		expect(visible(sourceCheck.renderCall!({ claim: "   " }, theme, context()))[0]).toBe(" ⦁ source_check …");
	});

	it("摘要统计来源和引用片段", () => {
		const lines = visible(sourceCheck.renderResult!(
			{ content: [{ type: "text", text: "# Source check" }], details: { sourceCount: 2, passageCount: 1 } },
			{ expanded: false, isPartial: false },
			theme,
			context({ durationMs: 900 }),
		));
		expect(lines[0]).toContain("Done in 0.900s (2 sources, 1 passage)");
		const empty = visible(sourceCheck.renderResult!(
			{ content: [{ type: "text", text: "none" }], details: { sourceCount: 0, passageCount: 0 } },
			{ expanded: false, isPartial: false },
			theme,
			context({ durationMs: 10 }),
		));
		expect(empty[0]).toContain("0 sources");
		expect(empty[0]).not.toContain("passage");
	});
});

describe("运行指示点", () => {
	it("运行中按帧脉冲，结束后清理定时器", () => {
		vi.useFakeTimers();
		const invalidate = vi.fn();
		const rgbTheme = createTheme({
			getFgAnsi: (color: string) => color === "borderMuted" ? "\x1b[38;2;20;20;20m" : "\x1b[38;2;80;160;255m",
			getColorMode: () => "truecolor",
		});
		const call = search.renderCall!({ query: "hello" }, rgbTheme, context({ isPartial: true, executionStarted: true, invalidate, toolCallId: "pulse" }));
		expect(call.render(80)[0]).toContain("\x1b[38;2;");
		vi.advanceTimersByTime(45);
		expect(invalidate).toHaveBeenCalled();
		search.renderResult!(
			{ content: [{ type: "text", text: "ok" }], details: { queryCount: 1, successfulQueries: 1, totalResults: 1 } },
			{ expanded: false, isPartial: false },
			rgbTheme,
			context({ isPartial: false, invalidate, toolCallId: "pulse", durationMs: 10 }),
		);
		invalidate.mockClear();
		vi.advanceTimersByTime(200);
		expect(invalidate).not.toHaveBeenCalled();
	});

	it("完成后的指示点使用成功色", () => {
		const state = {};
		const call = search.renderCall!({ query: "hello" }, theme, context({ state, toolCallId: "ok-search" }));
		search.renderResult!(
			{ content: [{ type: "text", text: "ok" }], details: { queryCount: 1, successfulQueries: 1, totalResults: 1 } },
			{ expanded: false, isPartial: false },
			theme,
			context({ state, toolCallId: "ok-search" }),
		);
		expect(call.render(80)[0]).toContain("\x1b[32m⦁");
	});
});
