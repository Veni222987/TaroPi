import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { defaultSyncConfig, getSyncDirectory, loadSyncConfig, saveSyncConfig, type SyncConfig } from "./config.ts";
import { loadSyncState } from "./state.ts";
import { join } from "node:path";

const USAGE = "用法：/sync-setting repo <仓库地址> | auto on|off | reset";

// registerSyncSetting 注册 /sync-setting：设置远程仓库与自动同步开关，无参数时弹出选择器。
export function registerSyncSetting(pi: ExtensionAPI): void {
  pi.registerCommand("sync-setting", {
    description: "设置配置同步的远程仓库、自动同步开关和默认规则：/sync-setting [repo <url> | auto on|off | reset]",
    getArgumentCompletions: (prefix) => completeArguments(prefix),
    handler: async (args, ctx) => {
      await handleSyncSetting(args, ctx);
    },
  });
}

async function handleSyncSetting(args: string, ctx: ExtensionCommandContext): Promise<void> {
  const loaded = loadSyncConfig();
  if (loaded.error) ctx.ui.notify(`同步配置有问题，已回退部分字段：${loaded.error}`, "warning");
  const [command, ...rest] = args.trim().split(/\s+/).filter(Boolean);
  if (!command) {
    await showMenu(ctx, loaded.config);
    return;
  }
  if (command === "repo") {
    setRepo(ctx, loaded.config, rest.join(" "));
    return;
  }
  if (command === "auto") {
    setAuto(ctx, loaded.config, rest.join(" "));
    return;
  }
  if (command === "reset") {
    if (rest.length > 0) {
      ctx.ui.notify(USAGE, "warning");
      return;
    }
    resetRules(ctx, loaded.config);
    return;
  }
  ctx.ui.notify(USAGE, "warning");
}

async function showMenu(ctx: ExtensionCommandContext, config: SyncConfig): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify(statusText(config), "info");
    return;
  }
  const choice = await ctx.ui.select("配置同步", [
    `设置远程仓库（当前：${config.repo ?? "未设置"}）`,
    `自动同步：${config.autoSync ? "开 → 关" : "关 → 开"}`,
    "恢复默认规则",
    "查看状态",
  ]);
  if (choice?.startsWith("设置远程仓库")) {
    const repo = await ctx.ui.input("远程 Git 仓库", config.repo ?? "git@github.com:user/pi-sync.git");
    if (repo !== undefined) setRepo(ctx, config, repo);
  } else if (choice?.startsWith("自动同步")) {
    setAuto(ctx, config, config.autoSync ? "off" : "on");
  } else if (choice === "恢复默认规则") {
    resetRules(ctx, config);
  } else if (choice === "查看状态") {
    ctx.ui.notify(statusText(config), "info");
  }
}

function setRepo(ctx: ExtensionCommandContext, config: SyncConfig, repo: string): void {
  const value = repo.trim();
  if (!value || /\s/.test(value)) {
    ctx.ui.notify("仓库地址不能为空，也不能包含空白", "warning");
    return;
  }
  saveSyncConfig({ ...config, repo: value });
  const auto = config.autoSync ? "" : "；当前自动同步已关闭，开启后才会同步";
  ctx.ui.notify(`已设置远程仓库，下次会话开始时同步${auto}`, "info");
}

function setAuto(ctx: ExtensionCommandContext, config: SyncConfig, value: string): void {
  if (value !== "on" && value !== "off") {
    ctx.ui.notify("用法：/sync-setting auto on|off", "warning");
    return;
  }
  const autoSync = value === "on";
  saveSyncConfig({ ...config, autoSync });
  ctx.ui.notify(autoSync ? "已开启自动同步，下次会话开始时生效" : "已关闭自动同步", "info");
}

function resetRules(ctx: ExtensionCommandContext, config: SyncConfig): void {
  const rules = defaultSyncConfig().rules;
  saveSyncConfig({ ...config, rules });
  const notes: string[] = [];
  if (!config.repo) notes.push("尚未设置仓库");
  if (!config.autoSync) notes.push("当前自动同步已关闭");
  const suffix = notes.length > 0 ? `；${notes.join("，")}` : "，下次会话开始时生效";
  ctx.ui.notify(`已恢复默认规则（共 ${rules.length} 条）${suffix}`, "info");
}

function statusText(config: SyncConfig): string {
  const state = config.repo ? loadSyncState(config.repo) : undefined;
  const baseline = state && Object.keys(state.bases).length > 0 ? `已记录 ${Object.keys(state.bases).length} 条` : "尚无";
  return [
    `仓库：${config.repo ?? "未设置"}`,
    `自动同步：${config.autoSync ? "开" : "关"}`,
    `规则：${config.rules.length} 条`,
    `配置文件：${join(getSyncDirectory(), "config.json")}`,
    `上次同步基线：${baseline}`,
  ].join("\n");
}

function completeArguments(prefix: string): AutocompleteItem[] | null {
  const items = [
    { value: "repo ", label: "repo", description: "设置远程 Git 仓库地址" },
    { value: "auto on", label: "auto on", description: "开启会话开始时自动同步" },
    { value: "auto off", label: "auto off", description: "关闭自动同步" },
    { value: "reset", label: "reset", description: "恢复默认同步规则" },
  ];
  const matched = items.filter((item) => item.value.startsWith(prefix) || item.label.startsWith(prefix));
  return matched.length > 0 ? matched : null;
}
