import { describe, expect, it, vi } from "vitest";
import type { CompactOptions, ExtensionContext, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { buildPrePlanCompactInstructions, canCompactForPlan, extractSummaryPlanTitle, runPrePlanCompact, type PlanCompactionSettings } from "./compact.ts";

let timestamp = 1_700_000_000_000;

function messageEntry(id: string, parentId: string | null, role: "user" | "assistant", text: string): SessionEntry {
	const time = timestamp++;
	const message = role === "user"
		? { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: time }
		: {
			role: "assistant" as const, api: "anthropic-messages", provider: "test", model: "m",
			content: [{ type: "text" as const, text }], stopReason: "stop" as const, timestamp: time,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
	return { type: "message", id, parentId, timestamp: new Date(time).toISOString(), message } as SessionMessageEntry;
}

function appendTurns(entries: SessionEntry[], parentId: string | null, turns: [string, string][], prefix: string): string | null {
	let previous = parentId;
	turns.forEach(([userText, assistantText], index) => {
		const user = messageEntry(`${prefix}-user-${index}`, previous, "user", userText);
		entries.push(user); previous = user.id;
		const assistant = messageEntry(`${prefix}-assistant-${index}`, previous, "assistant", assistantText);
		entries.push(assistant); previous = assistant.id;
	});
	return previous;
}

function conversation(turns: [string, string][]): SessionEntry[] {
	const entries: SessionEntry[] = [];
	appendTurns(entries, null, turns, "turn");
	return entries;
}

function compactionEntry(id: string, parentId: string | null, summary: string, firstKeptEntryId: string): SessionEntry {
	const time = timestamp++;
	return { type: "compaction", id, parentId, timestamp: new Date(time).toISOString(), summary, firstKeptEntryId, tokensBefore: 100 };
}

const model = { provider: "test", id: "m" } as ExtensionContext["model"];
const smallSettings: PlanCompactionSettings = { compaction: { enabled: false, keepRecentTokens: 1 } };

describe("canCompactForPlan", () => {
	it("空会话、末尾已是压缩和短对话不触发压缩", () => {
		expect(canCompactForPlan([], undefined, model)).toBe(false);
		const short = conversation([["短问题", "短回答"], ["再短问题", "再短回答"]]);
		expect(canCompactForPlan(short, undefined, model)).toBe(false);
		const compacted = conversation([["问题", "回答"]]);
		compacted.push(compactionEntry("c1", compacted.at(-1)!.id, "摘要", compacted[0]!.id));
		expect(canCompactForPlan(compacted, smallSettings, model)).toBe(false);
	});

	it("超过 keepRecentTokens 的多轮对话可压缩，禁用自动压缩不影响手动前置压缩", () => {
		const entries = conversation([["第一轮问题", "第一轮回答"], ["第二轮问题", "第二轮回答"]]);
		expect(canCompactForPlan(entries, smallSettings, model)).toBe(true);
		expect(canCompactForPlan(entries, { compaction: { enabled: true, keepRecentTokens: 0 } }, model)).toBe(true);
	});

	it("模型级 modelOverrides 优先于全局 keepRecentTokens", () => {
		const entries = conversation([["第一轮问题", "第一轮回答"], ["第二轮问题", "第二轮回答"]]);
		const settings: PlanCompactionSettings = {
			compaction: { keepRecentTokens: 100_000, modelOverrides: { "test/m": { keepRecentTokens: 1 } } },
		};
		expect(canCompactForPlan(entries, settings, model)).toBe(true);
		expect(canCompactForPlan(entries, settings, { provider: "test", id: "other" } as ExtensionContext["model"])).toBe(false);
	});

	it("单个大回合通过分片前缀摘要压缩，旧压缩后新增对话仍可再次压缩", () => {
		const single = conversation([["长".repeat(200), "答".repeat(200)]]);
		expect(canCompactForPlan(single, smallSettings, model)).toBe(true);
		const entries = conversation([["旧问题", "旧回答"], ["保留问题", "保留回答"]]);
		const firstKept = entries[2]!;
		const compaction = compactionEntry("c1", entries.at(-1)!.id, "旧摘要", firstKept.id);
		entries.push(compaction);
		appendTurns(entries, compaction.id, [[`新问题${"长".repeat(200)}`, "新回答"], ["再次提问", "再次回答"]], "after");
		expect(canCompactForPlan(entries, smallSettings, model)).toBe(true);
	});
});

describe("前置压缩指令与标题提取", () => {
	it("指令保留计划相关上下文并要求输出计划标题与任务边界", () => {
		const instructions = buildPrePlanCompactInstructions("  整理同步规则\n保留换行  ");
		expect(instructions).toContain("计划标题：");
		expect(instructions).toContain("约束与偏好");
		expect(instructions).toContain("关键文件路径与符号");
		expect(instructions).toContain("只保留已出现的信息");
		expect(instructions).toContain("<plan-task>\n整理同步规则\n保留换行\n</plan-task>");
	});

	it.each([
		["## Goal\n计划标题：修复同步规则\n## Progress", "修复同步规则"],
		["标题: 简短标题\n详情", "简短标题"],
		["**计划标题：** 粗体标题\n摘要", "粗体标题"],
		["**计划标题：粗体标题**\n摘要", "粗体标题"],
		[`计划标题：${"长".repeat(30)}`, "长".repeat(20)],
		["计划标题：修复 / 同步 :*?<>|\n摘要", "修复-同步"],
	])("摘要标题提取 %s", (summary, expected) => {
		expect(extractSummaryPlanTitle(summary)).toBe(expected);
	});

	it.each(["没有标题的摘要", "计划标题：/:*?<>|\n1. 下一步", "计划标题：\n1. 下一步"])("摘要无合法标题返回 undefined：%s", (summary) => {
		expect(extractSummaryPlanTitle(summary)).toBeUndefined();
	});
});

describe("runPrePlanCompact", () => {
	function context(compact: (options?: CompactOptions) => void): ExtensionContext {
		return { compact } as unknown as ExtensionContext;
	}

	it("传递自定义指令并从摘要提取标题", async () => {
		const compact = vi.fn<(options?: CompactOptions) => void>();
		const pending = runPrePlanCompact(context(compact), "修复缓存", new AbortController().signal, () => false);
		expect(compact).toHaveBeenCalledTimes(1);
		expect(compact.mock.calls[0]?.[0]?.customInstructions).toContain("修复缓存");
		expect(compact.mock.calls[0]?.[0]?.customInstructions).toContain("计划标题：");
		compact.mock.calls[0]?.[0]?.onComplete?.({ summary: "计划标题：缓存修复\n摘要", firstKeptEntryId: "entry", tokensBefore: 10 });
		await expect(pending).resolves.toEqual({ status: "compacted", summary: "计划标题：缓存修复\n摘要", title: "缓存修复" });
	});

	it("识别取消、已压缩/会话过小跳过与真实失败", async () => {
		const cancelled = vi.fn<(options?: CompactOptions) => void>();
		const cancelledPending = runPrePlanCompact(context(cancelled), "取消", new AbortController().signal, () => true);
		await expect(cancelledPending).resolves.toEqual({ status: "cancelled" });
		expect(cancelled).not.toHaveBeenCalled();

		for (const [message, expected] of [
			["Already compacted", { status: "skipped" }],
			["Nothing to compact (session too small)", { status: "skipped" }],
			["provider 不可用", { status: "failed", message: "provider 不可用" }],
		] as const) {
			const compact = vi.fn<(options?: CompactOptions) => void>();
			const pending = runPrePlanCompact(context(compact), "任务", new AbortController().signal, () => false);
			compact.mock.calls[0]?.[0]?.onError?.(new Error(message));
			await expect(pending).resolves.toEqual(expected);
		}
	});

	it("已取消标志在回调前设置时视为取消", async () => {
		let aborted = false;
		const compact = vi.fn<(options?: CompactOptions) => void>();
		const pending = runPrePlanCompact(context(compact), "任务", new AbortController().signal, () => aborted);
		aborted = true;
		compact.mock.calls[0]?.[0]?.onError?.(new Error("Compaction cancelled"));
		await expect(pending).resolves.toEqual({ status: "cancelled" });
	});
});
