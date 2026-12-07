import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
  collectUsageTotalsFromEntries,
  estimateProjectionTokens,
  resetContextEstimateCache,
  resolveContextUsage,
  type ContextEstimateCache,
} from "./context-usage.ts";

function textMessage(role: "system" | "user", text: string): AgentMessage {
  return { role, content: text } as AgentMessage;
}

function assistantMessage(text: string): AgentMessage {
  return { role: "assistant", content: [{ type: "text", text }] } as AgentMessage;
}

function createContext(options: {
  usage?: { tokens: number | null; percent: number | null; contextWindow: number };
  sessionId?: string;
  leafId?: string | null;
  entries?: unknown[];
  project?: () => { messages: AgentMessage[] };
  omitProjection?: boolean;
  entriesError?: boolean;
}): { ctx: ExtensionContext; project: ReturnType<typeof vi.fn> } {
  const project = vi.fn(options.project ?? (() => ({ messages: [] as AgentMessage[] })));
  const sessionManager: Record<string, unknown> = {
    getSessionId: () => options.sessionId ?? "session-1",
    getLeafId: () => options.leafId === undefined ? "leaf-1" : options.leafId,
    getEntries: () => {
      if (options.entriesError) throw new Error("entries unavailable");
      return options.entries ?? [];
    },
  };
  if (!options.omitProjection) sessionManager.buildSessionProjection = project;
  return {
    project,
    ctx: {
      getContextUsage: () => options.usage,
      sessionManager,
    } as unknown as ExtensionContext,
  };
}

describe("投影 token 估算", () => {
  it("只计最后一条 system，并累加全部非 system 消息", () => {
    const messages = [
      textMessage("system", "old".repeat(100)),
      textMessage("user", "hello"),
      textMessage("system", "new".repeat(100)),
      assistantMessage("answer"),
    ];
    const expected = estimateTokens(messages[2]!) + estimateTokens(messages[1]!) + estimateTokens(messages[3]!);
    expect(estimateProjectionTokens(messages)).toBe(expected);
    expect(estimateProjectionTokens(messages)).not.toBe(expected + estimateTokens(messages[0]!));
  });

  it("没有 system 时只估算对话消息", () => {
    const messages = [textMessage("user", "hello"), assistantMessage("answer")];
    expect(estimateProjectionTokens(messages)).toBe(estimateTokens(messages[0]!) + estimateTokens(messages[1]!));
  });
});

describe("上下文用量解析", () => {
  it("精确用量直接透传，不读投影", () => {
    const { ctx, project } = createContext({
      usage: { tokens: 52_400, percent: 10.5, contextWindow: 500_000 },
    });
    expect(resolveContextUsage(ctx, {})).toEqual({
      kind: "exact",
      tokens: 52_400,
      percent: 10.5,
      contextWindow: 500_000,
    });
    expect(project).not.toHaveBeenCalled();
  });

  it("0 token 的真实用量仍是 exact", () => {
    const { ctx, project } = createContext({ usage: { tokens: 0, percent: 0, contextWindow: 1000 } });
    expect(resolveContextUsage(ctx, {})?.kind).toBe("exact");
    expect(project).not.toHaveBeenCalled();
  });

  it("缺少用量或窗口无效时不展示上下文", () => {
    const missing = createContext({});
    expect(resolveContextUsage(missing.ctx, {})).toBeUndefined();
    const invalidWindow = createContext({ usage: { tokens: 10, percent: 1, contextWindow: 0 } });
    expect(resolveContextUsage(invalidWindow.ctx, {})).toBeUndefined();
  });

  it("tokens 为 null 时估算当前投影，并按 session、leaf 和条目数缓存", () => {
    const messages = [textMessage("system", "s".repeat(40)), textMessage("user", "u".repeat(40))];
    const entries = [{ id: "1" }];
    let leafId = "leaf-a";
    let sessionId = "session-a";
    const { ctx, project } = createContext({
      usage: { tokens: null, percent: null, contextWindow: 1000 },
      project: () => ({ messages: [...messages] }),
    });
    const sessionManager = ctx.sessionManager as unknown as {
      getSessionId: () => string;
      getLeafId: () => string;
      getEntries: () => unknown[];
    };
    sessionManager.getSessionId = () => sessionId;
    sessionManager.getLeafId = () => leafId;
    sessionManager.getEntries = () => entries;
    const cache: ContextEstimateCache = {};

    const first = resolveContextUsage(ctx, cache);
    const second = resolveContextUsage(ctx, cache);
    expect(first?.kind).toBe("estimated");
    expect(first?.tokens).toBe(estimateProjectionTokens(messages));
    expect(second).toEqual(first);
    expect(project).toHaveBeenCalledTimes(1);

    messages.push(assistantMessage("a".repeat(400)));
    entries.push({ id: "2" });
    const grown = resolveContextUsage(ctx, cache);
    expect(grown?.tokens).toBeGreaterThan(first?.tokens ?? 0);
    expect(project).toHaveBeenCalledTimes(2);

    leafId = "leaf-b";
    messages.push(textMessage("user", "more"));
    const moved = resolveContextUsage(ctx, cache);
    expect(moved?.tokens).toBeGreaterThan(grown?.tokens ?? 0);
    expect(project).toHaveBeenCalledTimes(3);
    expect(resolveContextUsage(ctx, cache)?.tokens).toBe(moved?.tokens);
    expect(project).toHaveBeenCalledTimes(3);

    sessionId = "session-b";
    expect(resolveContextUsage(ctx, cache)?.tokens).toBe(moved?.tokens);
    expect(project).toHaveBeenCalledTimes(4);

    resetContextEstimateCache(cache);
    expect(resolveContextUsage(ctx, cache)?.tokens).toBe(moved?.tokens);
    expect(project).toHaveBeenCalledTimes(5);
  });

  it("投影不可用或抛错时降级为 unknown，且不把失败写入缓存", () => {
    const missing = createContext({
      usage: { tokens: null, percent: null, contextWindow: 8000 },
      omitProjection: true,
    });
    expect(resolveContextUsage(missing.ctx, {})).toEqual({
      kind: "unknown",
      tokens: null,
      percent: null,
      contextWindow: 8000,
    });

    const messages = [textMessage("user", "hello")];
    let fail = true;
    const { ctx, project } = createContext({
      usage: { tokens: null, percent: null, contextWindow: 8000 },
      entries: [{ id: "1" }],
      project: () => {
        if (fail) throw new Error("projection failed");
        return { messages };
      },
    });
    const cache: ContextEstimateCache = {};
    expect(resolveContextUsage(ctx, cache)?.kind).toBe("unknown");
    fail = false;
    expect(resolveContextUsage(ctx, cache)).toMatchObject({
      kind: "estimated",
      tokens: estimateProjectionTokens(messages),
    });
    expect(project).toHaveBeenCalledTimes(2);
  });

  it("读不到条目数时仍估算，但不复用旧缓存", () => {
    const messages = [textMessage("user", "hello")];
    const { ctx, project } = createContext({
      usage: { tokens: null, percent: null, contextWindow: 1000 },
      entriesError: true,
      project: () => ({ messages: [...messages] }),
    });
    const cache: ContextEstimateCache = {};
    expect(resolveContextUsage(ctx, cache)?.kind).toBe("estimated");
    messages.push(assistantMessage("a".repeat(40)));
    const grown = resolveContextUsage(ctx, cache);
    expect(grown?.tokens).toBe(estimateProjectionTokens(messages));
    expect(project).toHaveBeenCalledTimes(2);
  });
});

describe("历史用量汇总", () => {
  it("累计 assistant、toolResult、压缩、分支摘要和 usage 条目", () => {
    const totals = collectUsageTotalsFromEntries([
      { type: "message", message: { role: "assistant", usage: { input: 1, cacheRead: 2, cacheWrite: 3 } } },
      { type: "message", message: { role: "toolResult", usage: { input: 4, cacheRead: 5, cacheWrite: 6 } } },
      { type: "message", message: { role: "user", usage: { input: 100, cacheRead: 100, cacheWrite: 100 } } },
      { type: "compaction", usage: { input: 7, cacheRead: 8, cacheWrite: 9 } },
      { type: "branch_summary", usage: { input: 10, cacheRead: 11, cacheWrite: 12 } },
      { type: "usage", usage: { input: 13, cacheRead: 14, cacheWrite: Number.NaN } },
      { type: "model_change" },
      null,
    ]);
    expect(totals).toEqual({ input: 35, cacheRead: 40, cacheWrite: 30 });
  });

  it("没有条目时归零", () => {
    expect(collectUsageTotalsFromEntries(undefined)).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0 });
  });
});
