/**
 * HUD 插件：提供赛博朋克风格的常驻基础状态看板和跨扩展子版块宿主。
 * 外部包通过 taropi-hud/api 的 createHudClient 注册同时具有刷新与文本渲染能力的版块。
 *
 * 移植自 pi-shannon-statusline（https://github.com/RealAlexandreAI/pi-shannon-statusline）。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import {
  rgb, c, dim,
  FG, COMMENT, PINK, GREEN, ORANGE, CYAN, PURPLE, YELLOW, BLUE,
  R, D, SEP, DIVIDER, hudTheme,
} from "./theme.ts";
import { collectUsageTotalsFromEntries, resetContextEstimateCache, resolveContextUsage, type ContextEstimateCache, type ResolvedContextUsage } from "./context-usage.ts";
import { HUD_EVENTS, HUD_PROTOCOL_VERSION, type HudPanelProvider, type HudRefreshRequest } from "./protocol.ts";
import { HudPanelRegistry } from "./registry.ts";
import { AgentSessionPresenceStore, groupAgentDirectories, type AgentSessionStatus } from "./session-presence.ts";

const execFileAsync = promisify(execFile);
const panels = new HudPanelRegistry();
const HUD_HOST_SLOT = Symbol.for("taropi-hud-host");
const ASK_USER_BLOCKED_EVENT = "rpiv:ask-user:blocked";

interface AskUserBlockedEvent {
  active?: unknown;
}

interface GitStatus {
  branch: string;
  isDirty: boolean;
  ahead: number;
  behind: number;
  modified: number;
  added: number;
  deleted: number;
  untracked: number;
}

interface UsageTotals {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

let sessionStartTime = 0;
let modelProvider = "";
let modelId = "";
let cwd = "";
let agentRunActive = false;
let waitingForUser = false;
let presence: AgentSessionPresenceStore | undefined;
let cumInputTokens = 0;
let cumCacheReadTokens = 0;
let cumCacheWriteTokens = 0;
const contextEstimateCache: ContextEstimateCache = {};
let latestCtx: ExtensionContext | undefined;
let activeSession: symbol | undefined;
let hudRenderSuspended = false;
let pendingHudResume: ReturnType<typeof setTimeout> | undefined;
let pendingPresenceResync: ReturnType<typeof setTimeout> | undefined;

const PRESENCE_RESYNC_INTERVAL_MS = 50;
const PRESENCE_RESYNC_MAX_ATTEMPTS = 20;

const I_MODEL = "λ";
const I_PATH = "⌘";
const I_BRANCH = "⎇";
const I_CLOCK = "✦";
const I_CTX = "⊡";
const I_TOK = "Σ";
const I_HIT = "◎";

function abbreviateSegment(segment: string): string {
  if (segment.length <= 1) return segment;
  const extra = segment.match(/[-.](.)/);
  return extra ? `${segment[0]}${extra[0]}` : segment[0];
}

function truncateTailSegment(segment: string, maxLen: number): string {
  if (segment.length <= maxLen) return segment;
  if (maxLen <= 1) return "…";
  const extStart = segment.lastIndexOf(".");
  const hasExt = extStart > 0 && extStart < segment.length - 1;
  if (!hasExt) return `…${segment.slice(-(maxLen - 1))}`;
  const ext = segment.slice(extStart);
  const base = segment.slice(0, extStart);
  const budget = maxLen - ext.length - 1;
  if (budget <= 0) return `…${ext.slice(-(maxLen - 1))}`;
  return `…${base.slice(-budget)}${ext}`;
}

// shortenDisplayPath 将绝对路径转换为适合 HUD 显示的缩写路径。
export function shortenDisplayPath(fullPath: string, home: string, maxLen: number): string {
  if (!fullPath) return "";
  let display = fullPath;
  if (home && fullPath === home) return "~";
  if (home && fullPath.startsWith(home + "/")) display = "~" + fullPath.slice(home.length);

  const prefix = display.startsWith("~") ? "~" : display.startsWith("/") ? "/" : "";
  const rawParts = display.split("/").filter(Boolean);
  const parts = prefix === "~" ? rawParts.slice(1) : rawParts;
  if (parts.length <= 1) return display;

  const tail = parts.slice(-1);
  const head = parts.slice(0, -1).map(abbreviateSegment);
  let shortened = [...head, ...tail].join("/");
  if (prefix) shortened = prefix + "/" + shortened;
  if (shortened.length <= maxLen) return shortened;

  const ellipsis = prefix + "/…/" + tail.join("/");
  if (ellipsis.length <= maxLen) return ellipsis;
  const budget = Math.max(1, maxLen - (prefix ? prefix.length + 4 : 3));
  return `${prefix ? prefix + "/" : ""}…/${truncateTailSegment(tail[0]!, budget)}`;
}

function ctxBar(percent: number, width: number): string {
  const safePercent = Math.min(100, Math.max(0, percent));
  const filled = Math.round((safePercent / 100) * width);
  const empty = width - filled;
  let start: [number, number, number];
  let end: [number, number, number];
  if (safePercent >= 85) {
    start = [90, 0, 48];
    end = [255, 0, 144];
  } else if (safePercent >= 70) {
    start = [122, 21, 0];
    end = [255, 107, 0];
  } else {
    start = [0, 51, 0];
    end = [57, 255, 20];
  }

  const cells: string[] = [];
  for (let index = 0; index < filled; index++) {
    const ratio = filled > 1 ? index / (filled - 1) : 1;
    cells.push(`${rgb(Math.round(start[0] + (end[0] - start[0]) * ratio), Math.round(start[1] + (end[1] - start[1]) * ratio), Math.round(start[2] + (end[2] - start[2]) * ratio))}█`);
  }
  return `${cells.join("")}${D}${"░".repeat(empty)}${R}`;
}

function ctxPctColor(percent: number): string {
  if (percent >= 85) return rgb(255, 0, 144);
  if (percent >= 70) return rgb(255, 107, 0);
  return rgb(57, 255, 20);
}

function fmtTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
  return `${tokens}`;
}

function fmtDuration(milliseconds: number): string {
  if (milliseconds < 1000) return `${milliseconds}ms`;
  const seconds = milliseconds / 1000;
  if (seconds < 60) return `${seconds.toFixed(0)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${Math.round(seconds % 60)}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

// formatUsageSummary 拼出 Token 用量、缓存命中率和可选会话时长；估算值加 ~，未知用量显示 ?。
export function formatUsageSummary(tokens: number | null, hitRatePercent: number, elapsedMs?: number, estimated = false): string {
  const tokenLabel = tokens !== null && Number.isFinite(tokens) ? estimated ? `~${fmtTokens(tokens)}` : fmtTokens(tokens) : "?";
  const summary = `${c(I_TOK, CYAN)} ${c(tokenLabel, FG)} ${c(I_HIT, PURPLE)} ${c(`${hitRatePercent.toFixed(0)}%`, FG)}`;
  if (elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs < 0) return summary;
  return `${summary} ${c(I_CLOCK, COMMENT)} ${c(fmtDuration(elapsedMs), COMMENT)}`;
}

function contextWindowLabel(contextWindow: number): string {
  if (contextWindow >= 1_000_000) return `${(contextWindow / 1_000_000).toFixed(1)}M`;
  if (contextWindow >= 1000) return `${Math.round(contextWindow / 1000)}k`;
  return "";
}

function appendContextUsage(parts: string[], usage: ResolvedContextUsage, hitRatePercent: number, elapsedMs?: number): void {
  const tokens = usage.tokens;
  const percent = usage.percent;
  const known = usage.kind !== "unknown" && percent !== null && tokens !== null;
  const barPercent = known ? percent : 0;
  const percentText = known ? `${usage.kind === "estimated" ? "~" : ""}${percent.toFixed(1)}%` : "?";
  let contextText = `${c(I_CTX, CYAN)} ${ctxBar(barPercent, 10)} ${c(percentText, ctxPctColor(barPercent))}`;
  const windowLabel = contextWindowLabel(usage.contextWindow);
  if (windowLabel) contextText += ` ${dim(`(${windowLabel})`)}`;
  parts.push(contextText);
  parts.push(formatUsageSummary(known ? tokens : null, hitRatePercent, elapsedMs, known && usage.kind === "estimated"));
}

// loadUsageTotals 用当前会话条目重建累计命中率；读不到条目时归零。
function loadUsageTotals(ctx: ExtensionContext): void {
  let entries: readonly unknown[] | undefined;
  try {
    const loaded = ctx.sessionManager.getEntries?.();
    if (Array.isArray(loaded)) entries = loaded;
  } catch {
    entries = undefined;
  }
  const totals = collectUsageTotalsFromEntries(entries);
  cumInputTokens = totals.input;
  cumCacheReadTokens = totals.cacheRead;
  cumCacheWriteTokens = totals.cacheWrite;
}

async function getGit(directory: string): Promise<GitStatus | null> {
  if (!directory) return null;
  try {
    const { stdout: branchOutput } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: directory,
      timeout: 1500,
      encoding: "utf8",
    });
    const branch = branchOutput.trim();
    if (!branch) return null;

    let isDirty = false;
    let modified = 0;
    let added = 0;
    let deleted = 0;
    let untracked = 0;
    try {
      const { stdout: statusOutput } = await execFileAsync("git", ["--no-optional-locks", "status", "--porcelain"], {
        cwd: directory,
        timeout: 1500,
        encoding: "utf8",
      });
      const statusLines = statusOutput.trim().split("\n").filter(Boolean);
      isDirty = statusLines.length > 0;
      for (const line of statusLines) {
        if (line.startsWith("??")) untracked++;
        else if (line[0] === "A") added++;
        else if (line[0] === "D" || line[1] === "D") deleted++;
        else if (line[0] === "M" || line[1] === "M" || line[0] === "R" || line[0] === "C") modified++;
      }
    } catch {
      // Git 状态细节不可用时仍显示分支。
    }

    let ahead = 0;
    let behind = 0;
    try {
      const { stdout: revisionOutput } = await execFileAsync("git", ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"], {
        cwd: directory,
        timeout: 1500,
        encoding: "utf8",
      });
      const parts = revisionOutput.trim().split(/\s+/);
      if (parts.length === 2) {
        behind = Number.parseInt(parts[0]!, 10) || 0;
        ahead = Number.parseInt(parts[1]!, 10) || 0;
      }
    } catch {
      // 没有 upstream 时不显示同步状态。
    }
    return { branch, isDirty, ahead, behind, modified, added, deleted, untracked };
  } catch {
    return null;
  }
}

function buildHud(ctx: ExtensionContext, git: GitStatus | null): string[] {
  const lines: string[] = [DIVIDER];
  const parts: string[] = [];
  const home = homedir();

  if (cwd) parts.push(`${c(I_PATH, ORANGE)} ${c(shortenDisplayPath(cwd, home, 30), ORANGE)}`);
  if (git) {
    let gitText = `${c(I_BRANCH, CYAN)} ${c(`${git.branch}${git.isDirty ? "*" : ""}`, CYAN)}`;
    const details: string[] = [];
    if (git.ahead > 0) details.push(c(`↑${git.ahead}`, GREEN));
    if (git.behind > 0) details.push(c(`↓${git.behind}`, PINK));
    if (git.modified > 0) details.push(c(`!${git.modified}`, PINK));
    if (git.added > 0) details.push(c(`+${git.added}`, GREEN));
    if (git.deleted > 0) details.push(c(`✘${git.deleted}`, PINK));
    if (git.untracked > 0) details.push(c(`?${git.untracked}`, COMMENT));
    if (details.length > 0) gitText += ` ${details.join(" ")}`;
    parts.push(gitText);
  }
  parts.push(formatModel());

  try {
    const usage = resolveContextUsage(ctx, contextEstimateCache);
    if (usage) {
      const cacheTotal = cumInputTokens + cumCacheReadTokens + cumCacheWriteTokens;
      const cacheHitRate = cacheTotal > 0 ? (cumCacheReadTokens / cacheTotal) * 100 : 0;
      const elapsed = sessionStartTime > 0 ? Date.now() - sessionStartTime : undefined;
      appendContextUsage(parts, usage, cacheHitRate, elapsed);
    }
  } catch {
    // 上下文用量暂不可用时保留其他基础信息。
  }

  lines.push(parts.join(` ${SEP} `));
  const directories = groupAgentDirectories(presence?.getRecords() ?? []);
  lines.push(formatAgentStatusLine("idle", directories.idle));
  lines.push(formatAgentStatusLine("working", directories.working));

  for (const panel of panels.get()) {
    try {
      const panelLines = panel.provider.render(panel.state, hudTheme, 67);
      if (panelLines.length > 0) {
        lines.push(DIVIDER);
        lines.push(...panelLines);
      }
    } catch {
      lines.push(DIVIDER);
      lines.push(`${c("!", PINK)} ${c(panel.provider.key, PINK)} ${dim("渲染失败")}`);
    }
  }
  return lines;
}

function formatModel(): string {
  if (modelProvider && modelId) return `${c(I_MODEL, BLUE)} ${c(modelProvider, COMMENT)}${dim("/")}${c(modelId, BLUE)}`;
  if (modelId) return `${c(I_MODEL, BLUE)} ${c(modelId, BLUE)}`;
  if (modelProvider) return `${c(I_MODEL, BLUE)} ${c(modelProvider, BLUE)}`;
  return `${c(I_MODEL, BLUE)} ${c("pi", BLUE)}`;
}

function formatAgentStatusLine(status: "idle" | "working", directories: readonly string[]): string {
  const color = status === "idle" ? GREEN : YELLOW;
  const label = `${status}:`;
  if (directories.length === 0) return `${c(label, color)} ${dim("—")}`;
  const paths = directories.map((directory) => c(shortenDisplayPath(directory, homedir(), 60), FG));
  return `${c(label, color)} ${paths.join(`${dim(", ")} `)}`;
}

function clearHud(ctx?: ExtensionContext): void {
  const target = ctx ?? latestCtx;
  try {
    if (target?.mode === "tui") target.ui.setWidget("taropi-hud", undefined, { placement: "belowEditor" });
  } catch {
    // UI 已不可用时，不能阻断后续生命周期清理。
  }
}

// resolvePresenceStatus 计算当前会话状态；ctx 不可用或已过期时返回 undefined。
function resolvePresenceStatus(ctx?: ExtensionContext): AgentSessionStatus | undefined {
  const target = ctx ?? latestCtx;
  if (!activeSession || !target) return undefined;
  try {
    if (target.mode !== "tui") return undefined;
    return waitingForUser || (!agentRunActive && target.isIdle()) ? "idle" : "working";
  } catch {
    return undefined;
  }
}

function syncPresence(ctx?: ExtensionContext): AgentSessionStatus | undefined {
  const status = resolvePresenceStatus(ctx);
  if (status) presence?.setStatus(status);
  return status;
}

function clearPresenceResync(): void {
  if (pendingPresenceResync) clearTimeout(pendingPresenceResync);
  pendingPresenceResync = undefined;
}

// 压缩事件先于 Pi 清除压缩标记，需要短暂重查直到状态真正变为 idle。
function schedulePresenceResync(ctx: ExtensionContext): void {
  clearPresenceResync();
  const session = activeSession;
  if (!session) return;
  let attempts = 0;
  const tick = (): void => {
    if (session !== activeSession) return;
    pendingPresenceResync = undefined;
    attempts += 1;
    const status = syncPresence(ctx);
    if (status === undefined || status === "idle" || attempts >= PRESENCE_RESYNC_MAX_ATTEMPTS) return;
    pendingPresenceResync = setTimeout(tick, PRESENCE_RESYNC_INTERVAL_MS);
    pendingPresenceResync.unref?.();
  };
  pendingPresenceResync = setTimeout(tick, PRESENCE_RESYNC_INTERVAL_MS);
  pendingPresenceResync.unref?.();
}

function suspendHudRendering(ctx?: ExtensionContext): void {
  hudRenderSuspended = true;
  if (pendingHudResume) clearTimeout(pendingHudResume);
  pendingHudResume = undefined;
  clearHud(ctx);
}

function scheduleHudResume(): void {
  const session = activeSession;
  if (!session || !hudRenderSuspended || pendingHudResume) return;
  pendingHudResume = setTimeout(() => {
    if (session !== activeSession) return;
    pendingHudResume = undefined;
    hudRenderSuspended = false;
    void refreshHud();
  }, 0);
  pendingHudResume.unref?.();
}

async function refreshHud(ctx?: ExtensionContext): Promise<void> {
  const session = activeSession;
  const target = ctx ?? latestCtx;
  if (!session || !target || hudRenderSuspended) return;
  try {
    if (target.mode !== "tui") return;
    const git = await getGit(cwd);
    if (session !== activeSession || hudRenderSuspended) return;
    const lines = buildHud(target, git);
    target.ui.setWidget("taropi-hud", lines, { placement: "belowEditor" });
  } catch {
    // HUD 基础信息或 UI 暂不可用时保留上一次终端内容。
  }
}

async function refreshPanels(request: HudRefreshRequest, ctx?: ExtensionContext): Promise<string[] | undefined> {
  const session = activeSession;
  const target = ctx ?? latestCtx;
  const registered = panels.get(request.key);
  if (!session || !target) return registered.map((panel) => panel.provider.key);
  const results = await panels.refresh(request.key, target, request.reason);
  if (session !== activeSession) return undefined;
  await refreshHud(target);
  if (session !== activeSession) return undefined;
  return results.flatMap((result, index) => result.status === "rejected" ? [registered[index]?.provider.key ?? "unknown"] : []);
}

function stopPresence(store?: AgentSessionPresenceStore): void {
  void store?.stop().catch(() => {
    // 单次写盘失败不阻断终止，残留记录会按心跳过期清理。
  });
}

function updateUsageTotals(message: unknown): void {
  const usage = getUsageTotals(message);
  if (!usage) return;
  cumInputTokens += usage.input ?? 0;
  cumCacheReadTokens += usage.cacheRead ?? 0;
  cumCacheWriteTokens += usage.cacheWrite ?? 0;
}

function getUsageTotals(message: unknown): UsageTotals | undefined {
  if (typeof message !== "object" || message === null || !("usage" in message)) return undefined;
  const usage = message.usage;
  if (typeof usage !== "object" || usage === null) return undefined;
  const usageRecord = usage as Record<string, unknown>;
  const input = typeof usageRecord.input === "number" ? usageRecord.input : undefined;
  const cacheRead = typeof usageRecord.cacheRead === "number" ? usageRecord.cacheRead : undefined;
  const cacheWrite = typeof usageRecord.cacheWrite === "number" ? usageRecord.cacheWrite : undefined;
  return { input, cacheRead, cacheWrite };
}

// registerHud 注册 HUD 宿主、基础状态看板和跨扩展刷新协议。
export function registerHud(pi: ExtensionAPI): void {
  const hostFlags = globalThis as typeof globalThis & Record<symbol, boolean | undefined>;
  if (hostFlags[HUD_HOST_SLOT]) return;
  hostFlags[HUD_HOST_SLOT] = true;
  let closed = false;

  pi.events.on(HUD_EVENTS.register, (value: unknown) => {
    if (closed) return;
    const registration = value as { version?: unknown; provider?: unknown } | undefined;
    const provider = registration?.provider as Partial<HudPanelProvider> | undefined;
    if (registration?.version !== HUD_PROTOCOL_VERSION || !provider || typeof provider.key !== "string") return;
    if (typeof provider.refresh !== "function" || typeof provider.render !== "function") return;
    if (provider.timeoutMs !== undefined && (!Number.isFinite(provider.timeoutMs) || provider.timeoutMs <= 0)) return;
    panels.register(provider as HudPanelProvider);
    return refreshPanels({ key: provider.key, reason: "initial" });
  });
  pi.events.on(HUD_EVENTS.unregister, (value: unknown) => {
    if (closed) return;
    const request = value as { key?: unknown; provider?: unknown } | undefined;
    if (typeof request?.key !== "string" || !request.provider) return;
    panels.unregister(request.key, request.provider as HudPanelProvider);
    return refreshHud();
  });
  pi.events.on(HUD_EVENTS.render, () => closed ? undefined : refreshHud());
  pi.events.on(HUD_EVENTS.refresh, async (value: unknown) => {
    if (closed) return;
    const request = value as Partial<HudRefreshRequest> | undefined;
    if (!request || (request.key !== undefined && typeof request.key !== "string")) return;
    const normalized: HudRefreshRequest = {
      key: request.key,
      reason: request.reason === "initial" || request.reason === "command" ? request.reason : "external",
      requestId: request.requestId,
    };
    const failedKeys = await refreshPanels(normalized);
    if (!closed && failedKeys && normalized.requestId) {
      pi.events.emit(HUD_EVENTS.refreshResult, { requestId: normalized.requestId, failedKeys });
    }
  });

  pi.registerCommand("hud-fresh", {
    description: "并发刷新全部 HUD 子版块并统一显示结果",
    handler: async (_args, ctx) => {
      if (closed) return;
      const failedKeys = await refreshPanels({ reason: "command" }, ctx);
      if (closed || !failedKeys) return;
      if (failedKeys.length > 0) ctx.ui.notify(`HUD 刷新完成，失败: ${failedKeys.join(", ")}`, "warning");
      else ctx.ui.notify("HUD 已刷新", "info");
    },
  });

  pi.events.on(ASK_USER_BLOCKED_EVENT, (value: unknown) => {
    if (closed || !activeSession) return;
    const event = value as AskUserBlockedEvent | undefined;
    if (event?.active === true) {
      waitingForUser = true;
      syncPresence();
      suspendHudRendering();
    } else if (event?.active === false) {
      waitingForUser = false;
      syncPresence();
      scheduleHudResume();
    }
  });
  pi.events.emit(HUD_EVENTS.hostReady, { version: HUD_PROTOCOL_VERSION });

  pi.on("session_shutdown", (_event, ctx) => {
    if (closed) return;
    closed = true;
    activeSession = undefined;
    latestCtx = undefined;
    resetContextEstimateCache(contextEstimateCache);
    panels.invalidate();
    stopPresence(presence);
    presence = undefined;
    clearPresenceResync();
    if (pendingHudResume) clearTimeout(pendingHudResume);
    pendingHudResume = undefined;
    hudRenderSuspended = false;
    hostFlags[HUD_HOST_SLOT] = false;
    clearHud(ctx);
  });

  pi.on("session_start", (_event, ctx) => {
    if (closed) return;
    const session = activeSession = Symbol();
    latestCtx = ctx;
    hudRenderSuspended = false;
    if (pendingHudResume) clearTimeout(pendingHudResume);
    pendingHudResume = undefined;
    clearPresenceResync();
    sessionStartTime = Date.now();
    cwd = ctx.cwd;
    agentRunActive = false;
    waitingForUser = false;
    resetContextEstimateCache(contextEstimateCache);
    loadUsageTotals(ctx);
    modelProvider = ctx.model?.provider ?? "";
    modelId = ctx.model?.id ?? "";
    if (ctx.mode === "tui") {
      stopPresence(presence);
      presence = new AgentSessionPresenceStore({
        onChange: () => { if (session === activeSession) void refreshHud(); },
        resolveStatus: () => session === activeSession ? resolvePresenceStatus() : undefined,
      });
      presence.start(ctx.sessionManager.getSessionId(), ctx.cwd, "idle");
      ctx.ui.setFooter(() => ({ invalidate() {}, render: () => [] }));
    }
    void refreshPanels({ reason: "initial" }, ctx).catch((error: unknown) => {
      console.warn("[taropi-hud] 初始化刷新失败：", error);
    });
  });

  pi.on("model_select", (event, ctx) => {
    if (closed || !activeSession) return;
    latestCtx = ctx;
    modelProvider = event.model?.provider ?? "";
    modelId = event.model?.id ?? "";
    void refreshHud(ctx);
  });
  pi.on("turn_end", (event, ctx) => {
    if (closed || !activeSession) return;
    latestCtx = ctx;
    updateUsageTotals(event.message);
    void refreshHud(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    if (closed || !activeSession) return;
    latestCtx = ctx;
    resetContextEstimateCache(contextEstimateCache);
    loadUsageTotals(ctx);
    void refreshHud(ctx);
  });
  pi.on("agent_start", (_event, ctx) => {
    if (closed || !activeSession) return;
    latestCtx = ctx;
    agentRunActive = true;
    syncPresence(ctx);
    void refreshHud(ctx);
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (closed || !activeSession) return;
    latestCtx = ctx;
    agentRunActive = false;
    syncPresence(ctx);
    void refreshHud(ctx);
  });
  pi.on("session_before_compact", (_event, ctx) => {
    if (closed || !activeSession) return;
    latestCtx = ctx;
    agentRunActive = true;
    syncPresence(ctx);
  });
  pi.on("session_compact", (_event, ctx) => {
    if (closed || !activeSession) return;
    latestCtx = ctx;
    agentRunActive = false;
    syncPresence(ctx);
    resetContextEstimateCache(contextEstimateCache);
    schedulePresenceResync(ctx);
    void refreshHud(ctx);
  });
  pi.on("session_compact_failed", (_event, ctx) => {
    if (closed || !activeSession) return;
    latestCtx = ctx;
    agentRunActive = false;
    syncPresence(ctx);
    schedulePresenceResync(ctx);
    void refreshHud(ctx);
  });
  pi.on("ui_prompt_start", (_event, ctx) => {
    if (closed || !activeSession) return;
    latestCtx = ctx;
    waitingForUser = true;
    syncPresence(ctx);
  });
  pi.on("ui_prompt_end", (_event, ctx) => {
    if (closed || !activeSession) return;
    latestCtx = ctx;
    waitingForUser = false;
    syncPresence(ctx);
  });
}

export { createHudClient } from "./api.ts";
export type { HudClient, HudPanelHandle } from "./api.ts";
export type { HudPanelProvider, HudPanelState, HudRefreshContext, HudRefreshReason } from "./protocol.ts";
