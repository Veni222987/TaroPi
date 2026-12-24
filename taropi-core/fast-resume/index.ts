import { stat } from "node:fs/promises";
import { SessionSelectorComponent, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { listFastSessions } from "./loader.ts";

const COMMAND = "fast-resume";
const SHORTCUT = "ctrl+r";
const DESCRIPTION = "快速打开会话树（先看当前项目，Tab 切全部）";

export interface FastResumeSubAgents {
  sessionFiles(): readonly string[];
  findRun(sessionPath: string): unknown | undefined;
  hasTrackedRuns(): boolean;
  openView(ctx: ExtensionContext, run: unknown): Promise<"main" | "picker">;
}

export interface FastResumeOptions {
  subAgents?: FastResumeSubAgents;
}

// registerFastResume 注册快速会话选择器及其快捷键；存在子会话时 Ctrl+R 也可在主会话忙碌时打开。
export function registerFastResume(pi: ExtensionAPI, options: FastResumeOptions = {}): void {
  const subAgents = options.subAgents;
  let pickerOpen = false;
  let pendingTarget: string | undefined;

  const switchTarget = async (ctx: ExtensionCommandContext, selected: string): Promise<void> => {
    if (!ctx.hasUI || ctx.mode !== "tui") {
      ctx.ui.notify("/fast-resume 需要 Pi 终端界面", "info");
      return;
    }
    if (!(await stat(selected).catch(() => undefined))?.isFile()) {
      ctx.ui.notify("所选会话文件已不可用，请重新打开列表", "warning");
      return;
    }
    if (!canOpen(ctx, true)) return;
    await ctx.switchSession(selected);
  };

  const requestSwitchViaCommand = (ctx: ExtensionContext, selected: string): void => {
    if (!ctx.isIdle() || ctx.hasPendingMessages()) {
      ctx.ui.notify("等待当前会话空闲后再切换", "info");
      return;
    }
    pendingTarget = selected;
    pi.sendUserMessage(`/${COMMAND}`, { expandPromptTemplates: true });
  };

  const openManaged = async (ctx: ExtensionContext, initial: unknown): Promise<void> => {
    if (!subAgents) return;
    let run = initial;
    for (;;) {
      const result = await subAgents.openView(ctx, run);
      if (result !== "picker") return;
      const current = ctx.sessionManager.getSessionFile();
      const selected = await pickSession(ctx, current, subAgents);
      if (!selected || selected === current) return;
      const next = subAgents.findRun(selected);
      if (next) {
        run = next;
        continue;
      }
      requestSwitchViaCommand(ctx, selected);
      return;
    }
  };

  pi.registerCommand(COMMAND, {
    description: DESCRIPTION,
    handler: async (_args, ctx) => {
      if (pendingTarget) {
        const target = pendingTarget;
        pendingTarget = undefined;
        await switchTarget(ctx, target);
        return;
      }
      if (pickerOpen || !canOpen(ctx, true, Boolean(subAgents && subAgents.hasTrackedRuns()))) return;
      pickerOpen = true;
      try {
        const current = ctx.sessionManager.getSessionFile();
        const selected = await pickSession(ctx, current, subAgents);
        if (!selected || selected === current) return;
        const run = subAgents?.findRun(selected);
        if (run) {
          await openManaged(ctx, run);
          return;
        }
        await switchTarget(ctx, selected);
      } finally {
        pickerOpen = false;
      }
    },
  });
  pi.registerShortcut(SHORTCUT, {
    description: DESCRIPTION,
    handler: async (ctx) => {
      if (!subAgents) {
        if (pickerOpen || !canOpen(ctx, false)) return;
        // 快捷键上下文没有 switchSession；由 Pi 分发到扩展命令，不提交给模型。
        pi.sendUserMessage(`/${COMMAND}`, { expandPromptTemplates: true });
        return;
      }
      if (!ctx.hasUI || ctx.mode !== "tui" || pickerOpen) return;
      const busyNow = !ctx.isIdle() || ctx.hasPendingMessages();
      if (busyNow && !subAgents.hasTrackedRuns()) {
        ctx.ui.notify("等待当前会话空闲后再切换", "info");
        return;
      }
      pickerOpen = true;
      try {
        const current = ctx.sessionManager.getSessionFile();
        const selected = await pickSession(ctx, current, subAgents);
        if (!selected || selected === current) return;
        const run = subAgents.findRun(selected);
        if (run) {
          await openManaged(ctx, run);
          return;
        }
        if (busyNow) {
          ctx.ui.notify("等待当前会话空闲后再切换", "info");
          return;
        }
        pendingTarget = selected;
        pi.sendUserMessage(`/${COMMAND}`, { expandPromptTemplates: true });
      } finally {
        pickerOpen = false;
      }
    },
  });
}

function canOpen(ctx: ExtensionContext, notifyUnavailable: boolean, allowBusy = false): boolean {
  if (!ctx.hasUI || ctx.mode !== "tui") {
    if (notifyUnavailable) ctx.ui.notify("/fast-resume 需要 Pi 终端界面", "info");
    return false;
  }
  if (!allowBusy && (!ctx.isIdle() || ctx.hasPendingMessages())) {
    ctx.ui.notify("等待当前会话空闲后再切换", "info");
    return false;
  }
  return true;
}

function pickSession(
  ctx: ExtensionContext,
  current: string | undefined,
  subAgents?: FastResumeSubAgents,
): Promise<string | undefined> {
  const cwd = ctx.sessionManager.getCwd();
  const sessionDir = ctx.sessionManager.getSessionDir();
  const extraPaths = subAgents ? [...subAgents.sessionFiles()] : undefined;
  return ctx.ui.custom<string | undefined>((tui, _theme, keybindings, done) => {
    return new SessionSelectorComponent(
      (onProgress, signal) => listFastSessions({ cwd, sessionDir, scope: "current", onProgress, signal, extraPaths }),
      (onProgress, signal) => listFastSessions({ cwd, sessionDir, scope: "all", onProgress, signal, extraPaths }),
      done,
      () => done(undefined),
      () => done(undefined),
      () => tui.requestRender(),
      { keybindings, showRenameHint: false },
      current,
    );
  }, { blocked: { kind: "question", message: "选择要恢复的会话" } });
}
