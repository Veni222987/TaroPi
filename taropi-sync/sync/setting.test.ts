import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadSyncConfig, saveSyncConfig } from "./config.ts";
import { registerSyncSetting } from "./setting.ts";

const directories: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function isolate(): void {
  const directory = mkdtempSync(join(tmpdir(), "taropi-sync-setting-"));
  directories.push(directory);
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
}

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];

function setup(ui: Partial<ExtensionCommandContext["ui"]> = {}, hasUI = true): { command: Command; notify: ReturnType<typeof vi.fn> } {
  isolate();
  let command: Command | undefined;
  const api = { registerCommand: vi.fn((_name: string, registered: Command) => { command = registered; }) } as unknown as ExtensionAPI;
  registerSyncSetting(api);
  const notify = vi.fn();
  const ctx = { hasUI, ui: { notify, select: vi.fn(), input: vi.fn(), ...ui } } as unknown as ExtensionCommandContext;
  const registered = command!;
  return { command: { ...registered, handler: (args) => registered.handler(args, ctx) }, notify };
}

describe("/sync-setting", () => {
  it("保存仓库和自动同步开关，并拒绝非法参数", async () => {
    const repo = setup();
    await repo.command.handler("repo git@github.com:user/pi-sync.git", {} as ExtensionCommandContext);
    expect(loadSyncConfig().config.repo).toBe("git@github.com:user/pi-sync.git");
    expect(repo.notify).toHaveBeenCalledWith(expect.stringContaining("下次会话开始时同步"), "info");

    const invalid = setup();
    await invalid.command.handler("repo bad url", {} as ExtensionCommandContext);
    expect(invalid.notify).toHaveBeenCalledWith(expect.stringContaining("不能包含空白"), "warning");
    expect(loadSyncConfig().config.repo).toBeUndefined();

    const auto = setup();
    await auto.command.handler("auto off", {} as ExtensionCommandContext);
    expect(loadSyncConfig().config.autoSync).toBe(false);
    await auto.command.handler("auto maybe", {} as ExtensionCommandContext);
    expect(auto.notify).toHaveBeenCalledWith("用法：/sync-setting auto on|off", "warning");
  });

  it("无界面时直接显示状态", async () => {
    const { command, notify } = setup({}, false);
    await command.handler("", {} as ExtensionCommandContext);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("自动同步：开"), "info");
  });

  it("选择器可以设置仓库、切换开关和查看状态", async () => {
    const select = vi.fn()
      .mockResolvedValueOnce("设置远程仓库（当前：未设置）")
      .mockResolvedValueOnce("自动同步：开 → 关")
      .mockResolvedValueOnce("查看状态");
    const input = vi.fn().mockResolvedValueOnce("git@github.com:user/pi-sync.git");
    const { command, notify } = setup({ select, input });
    await command.handler("", {} as ExtensionCommandContext);
    expect(loadSyncConfig().config.repo).toBe("git@github.com:user/pi-sync.git");

    await command.handler("   ", {} as ExtensionCommandContext);
    expect(loadSyncConfig().config.autoSync).toBe(false);

    await command.handler("", {} as ExtensionCommandContext);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("规则：2 条"), "info");
  });

  it("关闭自动同步时设置仓库会提醒先开启", async () => {
    const { command, notify } = setup();
    saveSyncConfig({ ...loadSyncConfig().config, autoSync: false });
    await command.handler("repo git@github.com:user/pi-sync.git", {} as ExtensionCommandContext);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("自动同步已关闭"), "info");
  });

  it("补全 repo 和 auto 参数", () => {
    const { command } = setup();
    expect(command.getArgumentCompletions?.("au")).toEqual([
      expect.objectContaining({ value: "auto on" }),
      expect.objectContaining({ value: "auto off" }),
    ]);
    expect(command.getArgumentCompletions?.("unknown")).toBeNull();
  });
});
