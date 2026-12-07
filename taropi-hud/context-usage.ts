import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { estimateTokens } from "@earendil-works/pi-coding-agent";

/** ResolvedContextUsage 上下文用量的解析结果：真实值、投影估算或未知。 */
export interface ResolvedContextUsage {
  kind: "exact" | "estimated" | "unknown";
  tokens: number | null;
  percent: number | null;
  contextWindow: number;
}

/** ContextEstimateCache 按会话、叶子和条目数缓存的投影估算。 */
export interface ContextEstimateCache {
  sessionId?: string;
  leafId?: string;
  entryCount?: number;
  tokens?: number;
}

/** UsageTokenTotals 从历史条目恢复出来的输入与缓存 token。 */
export interface UsageTokenTotals {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}

interface CacheKey {
  sessionId: string;
  leafId?: string;
  entryCount?: number;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function emptyTotals(): UsageTokenTotals {
  return { input: 0, cacheRead: 0, cacheWrite: 0 };
}

function usageRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  return value as Record<string, unknown>;
}

function addUsage(totals: UsageTokenTotals, value: unknown): void {
  const usage = usageRecord(value);
  if (!usage) return;
  if (finiteNumber(usage.input)) totals.input += usage.input;
  if (finiteNumber(usage.cacheRead)) totals.cacheRead += usage.cacheRead;
  if (finiteNumber(usage.cacheWrite)) totals.cacheWrite += usage.cacheWrite;
}

function entryUsage(entry: unknown): unknown {
  const record = usageRecord(entry);
  if (!record) return undefined;
  if (record.type === "usage" || record.type === "compaction" || record.type === "branch_summary") {
    return record.usage;
  }
  if (record.type !== "message") return undefined;
  const message = usageRecord(record.message);
  if (!message) return undefined;
  if (message.role !== "assistant" && message.role !== "toolResult") return undefined;
  return message.usage;
}

function readCacheKey(sessionManager: ExtensionContext["sessionManager"]): CacheKey {
  const key: CacheKey = { sessionId: "" };
  try {
    key.sessionId = sessionManager.getSessionId?.() ?? "";
  } catch {
    key.sessionId = "";
  }
  try {
    const leafId = sessionManager.getLeafId?.();
    if (typeof leafId === "string") key.leafId = leafId;
  } catch {
    key.leafId = undefined;
  }
  try {
    const entries = sessionManager.getEntries?.();
    if (Array.isArray(entries)) key.entryCount = entries.length;
  } catch {
    key.entryCount = undefined;
  }
  return key;
}

function readCachedTokens(cache: ContextEstimateCache, key: CacheKey): number | undefined {
  if (typeof key.entryCount !== "number" || typeof cache.tokens !== "number") return undefined;
  if (cache.sessionId !== key.sessionId || cache.leafId !== key.leafId || cache.entryCount !== key.entryCount) return undefined;
  return cache.tokens;
}

function storeCachedTokens(cache: ContextEstimateCache, key: CacheKey, tokens: number): void {
  if (typeof key.entryCount !== "number") return;
  cache.sessionId = key.sessionId;
  cache.leafId = key.leafId;
  cache.entryCount = key.entryCount;
  cache.tokens = tokens;
}

// estimateProjectionTokens 按当前生效的系统提示词和其余投影消息估算上下文 token。
export function estimateProjectionTokens(messages: readonly AgentMessage[]): number {
  let lastSystem: AgentMessage | undefined;
  let tokens = 0;
  for (const message of messages) {
    if (message.role === "system") {
      lastSystem = message;
      continue;
    }
    tokens += estimateTokens(message);
  }
  if (lastSystem) tokens += estimateTokens(lastSystem);
  return tokens;
}

// resetContextEstimateCache 清空投影估算缓存，避免跨会话或分支复用旧结果。
export function resetContextEstimateCache(cache: ContextEstimateCache): void {
  cache.sessionId = undefined;
  cache.leafId = undefined;
  cache.entryCount = undefined;
  cache.tokens = undefined;
}

// collectUsageTotalsFromEntries 汇总历史条目中的输入与缓存 token，供命中率恢复。
export function collectUsageTotalsFromEntries(entries: readonly unknown[] | undefined): UsageTokenTotals {
  const totals = emptyTotals();
  if (!entries) return totals;
  for (const entry of entries) addUsage(totals, entryUsage(entry));
  return totals;
}

// resolveContextUsage 优先返回真实上下文用量，未知时用会话投影估算并按条目数缓存。
export function resolveContextUsage(ctx: ExtensionContext, cache: ContextEstimateCache): ResolvedContextUsage | undefined {
  const usage = ctx.getContextUsage();
  if (!usage || !(usage.contextWindow > 0)) return undefined;
  const contextWindow = usage.contextWindow;
  if (finiteNumber(usage.tokens) && finiteNumber(usage.percent)) {
    return { kind: "exact", tokens: usage.tokens, percent: usage.percent, contextWindow };
  }

  const sessionManager = ctx.sessionManager;
  const key = readCacheKey(sessionManager);
  const cached = readCachedTokens(cache, key);
  if (cached !== undefined) {
    return { kind: "estimated", tokens: cached, percent: (cached / contextWindow) * 100, contextWindow };
  }
  if (typeof sessionManager.buildSessionProjection !== "function") {
    return { kind: "unknown", tokens: null, percent: null, contextWindow };
  }

  try {
    const tokens = estimateProjectionTokens(sessionManager.buildSessionProjection().messages);
    storeCachedTokens(cache, key, tokens);
    return { kind: "estimated", tokens, percent: (tokens / contextWindow) * 100, contextWindow };
  } catch {
    return { kind: "unknown", tokens: null, percent: null, contextWindow };
  }
}
