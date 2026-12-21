import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerSyncSetting } from "./sync/setting.ts";
import { runAutoSync } from "./sync/index.ts";

// registerTaroSync 注册 /sync-setting 命令，并在每次会话开始时自动同步。
export default function registerTaroSync(pi: ExtensionAPI): void {
  registerSyncSetting(pi);
  let clearNotificationContext: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    clearNotificationContext?.();
    let activeContext: ExtensionContext | undefined = ctx;
    clearNotificationContext = () => { activeContext = undefined; };
    void runAutoSync((message, level) => {
      if (activeContext?.hasUI) activeContext.ui.notify(message, level);
    }).catch((error: unknown) => {
      // 后台任务不经过 Pi 的事件异常处理，兜底不能再使用会话 ctx。
      console.warn("[taropi-sync] 自动同步异常：", error);
    });
  });
  pi.on("session_shutdown", () => {
    clearNotificationContext?.();
    clearNotificationContext = undefined;
  });
}
