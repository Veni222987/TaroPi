import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHudClient } from "taropi-hud/api";
import { compactUsingCuprum } from "./compactor.ts";
import { OfflineCompactSync } from "./offline.ts";
import { isOfflineCompacting } from "./ownership.ts";
import { AutoCompactRuntime } from "./scheduler.ts";
import { formatAutoCompactHud, formatOfflineStatus, readCompactionStats, type CompactionStats } from "./stats.ts";
import { AUTO_COMPACT_ENTRY, formatRulesStatus, isOfflineCompactRunner, type AutoCompactRule } from "./types.ts";
import { AutoCompactPanel } from "./ui.ts";

// registerAutoCompact 注册 /auto-compact、会话级调度、离线压缩和铜牌模型压缩。
export function registerAutoCompact(pi: ExtensionAPI): void {
  let active: ExtensionContext | undefined;
  let openingBlocked = false;
  let lifecycle = 0;
  const sync = new OfflineCompactSync({
    warn: (message) => {
      if (active) active.ui.notify(message, "warning");
      else console.warn(`[auto-compact] ${message}`);
    },
  });
  const runtime = new AutoCompactRuntime(
    (rules) => {
      pi.appendEntry(AUTO_COMPACT_ENTRY, { rules });
    },
    {
      onRulesSaved: (rules, ctx) => void sync.save(rules, ctx),
      onActivity: (ctx, settledAt) => sync.recordActivity(ctx, settledAt),
      onCompacted: (ctx) => sync.recordCompacted(ctx),
      onIdleConsumed: (ctx) => void sync.recordBusy(ctx),
    },
  );
  let compactionStats: CompactionStats = { count: 0 };
  const rememberCompactions = (ctx: { sessionManager: { getBranch(): readonly { type?: string; timestamp?: string }[] } }) => {
    compactionStats = readCompactionStats(ctx.sessionManager.getBranch());
  };
  const hud = createHudClient(pi);
  hud.register({
    key: "auto-compact",
    refresh: () => undefined,
    render(_state, theme) {
      const text = formatAutoCompactHud(runtime.snapshot(), compactionStats);
      if (!text) return [];
      return [`${theme.c("🗜 auto-compact", theme.CYAN)} ${theme.dim(text)}`];
    },
  });

  pi.registerCommand("auto-compact", {
    description: "配置当前会话的自动压缩策略（every / idle / cron）",
    handler: async (args, ctx) => {
      if (openingBlocked) return;
      runtime.ensureRestored(ctx);
      const command = args.trim();
      if (command === "clear") {
        runtime.save([], ctx);
        hud.render();
        ctx.ui.notify("已清空当前会话自动压缩策略", "info");
        return;
      }
      if (command === "status" || ctx.mode === "print" || !ctx.hasUI) {
        ctx.ui.notify(formatRulesStatus(runtime.snapshot()), command && command !== "status" ? "warning" : "info");
        if (command && command !== "status") ctx.ui.notify("用法: /auto-compact [status|clear]", "warning");
        return;
      }
      if (command) {
        ctx.ui.notify("用法: /auto-compact [status|clear]", "warning");
        return;
      }
      let panel: AutoCompactPanel | undefined;
      try {
        const edited = await ctx.ui.custom<AutoCompactRule[] | null>(
          (tui, theme, _keybindings, done) => {
            panel = new AutoCompactPanel(runtime.snapshot(), done, { tui, theme });
            return panel;
          },
          { overlay: true, overlayOptions: { anchor: "center", width: 72 } },
        );
        if (!edited) return;
        runtime.save(edited, ctx);
        hud.render();
        ctx.ui.notify(`已保存 ${edited.length} 条自动压缩策略`, "info");
      } finally {
        panel?.dispose();
      }
    },
  });

  pi.registerCommand("auto-compact-cron", {
    description: "查看或移除离线自动压缩的 cron 扫描任务",
    handler: async (args, ctx) => {
      const command = args.trim();
      if (command === "remove") {
        const result = await sync.removeCronTask();
        ctx.ui.notify(result.status === "failed" ? `移除失败：${result.message ?? "未知错误"}` : "已移除离线压缩 cron 任务", result.status === "failed" ? "warning" : "info");
        return;
      }
      if (command && command !== "status") {
        ctx.ui.notify("用法: /auto-compact-cron [status|remove]", "warning");
        return;
      }
      const status = await sync.status();
      ctx.ui.notify(formatOfflineStatus(status, Date.now()), "info");
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    if (isOfflineCompactRunner(ctx.mode)) return;
    const current = ++lifecycle;
    active = ctx;
    openingBlocked = true;
    const resume = runtime.restore(ctx, true);
    rememberCompactions(ctx);
    hud.render();
    const restored = await sync.start(runtime.snapshot(), ctx);
    if (current !== lifecycle) return;
    if (!restored) {
      // Pi 在 session_start 之前已读入历史，不能拿这份旧快照接着写。
      ctx.ui.notify("此会话正在离线压缩，请在压缩结束后重新打开。", "warning");
      ctx.shutdown();
      return;
    }
    openingBlocked = false;
    resume(restored);
  });
  pi.on("session_before_switch", async (event, ctx) => {
    const id = event.targetSessionFile && /_([\da-f-]{36})\.jsonl$/i.exec(basename(event.targetSessionFile))?.[1];
    if (!id || !await isOfflineCompacting(id)) return;
    ctx.ui.notify("目标会话正在离线压缩，请在压缩结束后重试。", "warning");
    return { cancel: true };
  });
  pi.on("session_shutdown", async (event) => {
    lifecycle += 1;
    active = undefined;
    runtime.stop();
    await sync.stop(event.reason === "reload");
  });
  pi.on("input", () => openingBlocked ? { action: "handled" } : undefined);
  pi.on("agent_start", (_event, ctx) => {
    if (openingBlocked || isOfflineCompactRunner(ctx.mode)) return;
    runtime.onBusy(ctx);
    return sync.recordBusy(ctx);
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (!openingBlocked && !isOfflineCompactRunner(ctx.mode)) return runtime.onSettled(ctx);
  });
  pi.on("ui_prompt_start", () => runtime.onPrompt(true));
  pi.on("ui_prompt_end", (_event, ctx) => runtime.onPrompt(false, ctx));
  pi.on("session_before_compact", async (event, ctx) => {
    if (openingBlocked) return { cancel: true };
    return compactUsingCuprum(event, ctx);
  });
  pi.on("session_compact", (_event, ctx) => {
    // 离线 RPC 只负责压缩，下一次到期时间由扫描器统一推进。
    if (openingBlocked || isOfflineCompactRunner(ctx.mode)) return;
    const saved = runtime.onCompacted(ctx);
    rememberCompactions(ctx);
    hud.render();
    return saved;
  });
  pi.on("session_tree", (_event, ctx) => {
    rememberCompactions(ctx);
    hud.render();
  });
  pi.on("session_compact_failed", (event, ctx) => {
    if (!isOfflineCompactRunner(ctx.mode)) runtime.onCompactFailed(ctx, event.errorMessage);
  });
}
