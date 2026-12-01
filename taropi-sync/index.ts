import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSyncSetting } from "./sync/setting.ts";
import { runAutoSync } from "./sync/index.ts";

// registerTaroSync 注册 /sync-setting 命令，并在每次会话开始时自动同步。
export default function registerTaroSync(pi: ExtensionAPI): void {
  registerSyncSetting(pi);
  pi.on("session_start", (_event, ctx) => {
    void runAutoSync(ctx);
  });
}
