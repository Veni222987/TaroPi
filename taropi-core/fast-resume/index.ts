import { stat } from "node:fs/promises";
import { SessionSelectorComponent, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { listFastSessions } from "./loader.ts";

const COMMAND = "fast-resume";
const SHORTCUT = "ctrl+r";
const DESCRIPTION = "快速打开会话树（先看当前项目，Tab 切全部）";

// registerFastResume 注册快速会话选择器及其快捷键。
export function registerFastResume(pi: ExtensionAPI): void {
  let pickerOpen = false;

  pi.registerCommand(COMMAND, {
    description: DESCRIPTION,
    handler: async (_args, ctx) => {
      if (pickerOpen || !canOpen(ctx, true)) return;
      pickerOpen = true;
      try {
        const current = ctx.sessionManager.getSessionFile();
        const selected = await pickSession(ctx, current);
        if (!selected || selected === current || !canOpen(ctx, true)) return;
        if (!(await stat(selected).catch(() => undefined))?.isFile()) {
          ctx.ui.notify("所选会话文件已不可用，请重新打开列表", "warning");
          return;
        }
        if (canOpen(ctx, true)) await ctx.switchSession(selected);
      } finally {
        pickerOpen = false;
      }
    },
  });
  pi.registerShortcut(SHORTCUT, {
    description: DESCRIPTION,
    handler: async (ctx) => {
      if (pickerOpen || !canOpen(ctx, false)) return;
      // 快捷键上下文没有 switchSession；由 Pi 分发到扩展命令，不提交给模型。
      pi.sendUserMessage(`/${COMMAND}`, { expandPromptTemplates: true });
    },
  });
}

function canOpen(ctx: ExtensionContext, notifyUnavailable: boolean): boolean {
  if (!ctx.hasUI || ctx.mode !== "tui") {
    if (notifyUnavailable) ctx.ui.notify("/fast-resume 需要 Pi 终端界面", "info");
    return false;
  }
  if (!ctx.isIdle() || ctx.hasPendingMessages()) {
    ctx.ui.notify("等待当前会话空闲后再切换", "info");
    return false;
  }
  return true;
}

function pickSession(ctx: ExtensionCommandContext, current: string | undefined): Promise<string | undefined> {
  const cwd = ctx.sessionManager.getCwd();
  const sessionDir = ctx.sessionManager.getSessionDir();
  return ctx.ui.custom<string | undefined>((tui, _theme, keybindings, done) => {
    return new SessionSelectorComponent(
      (onProgress, signal) => listFastSessions({ cwd, sessionDir, scope: "current", onProgress, signal }),
      (onProgress, signal) => listFastSessions({ cwd, sessionDir, scope: "all", onProgress, signal }),
      done,
      () => done(undefined),
      () => done(undefined),
      () => tui.requestRender(),
      { keybindings, showRenameHint: false },
      current,
    );
  }, { blocked: { kind: "question", message: "选择要恢复的会话" } });
}
