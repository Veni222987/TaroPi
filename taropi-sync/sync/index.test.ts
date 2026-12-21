import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import registerTaroSync from "../index.ts";
import * as syncConfig from "./config.ts";
import { saveSyncConfig, type SyncConfig } from "./config.ts";
import * as syncGit from "./git.ts";
import type { SyncRepo } from "./git.ts";
import { runAutoSync, runSync } from "./index.ts";
import { hashText } from "./rules.ts";
import { loadSyncState, saveSyncState } from "./state.ts";

const directories: string[] = [];
const now = () => new Date("2026-11-30T00:17:00.000Z");

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function layout(): { agentDir: string; syncDir: string } {
  const root = mkdtempSync(join(tmpdir(), "taropi-sync-"));
  directories.push(root);
  const agentDir = join(root, "agent");
  const syncDir = join(root, "sync");
  mkdirSync(agentDir);
  mkdirSync(join(syncDir, "repo"), { recursive: true });
  return { agentDir, syncDir };
}

function config(rules: SyncConfig["rules"], autoSync = true): SyncConfig {
  return { version: 1, repo: "git@github.com:user/pi-sync.git", autoSync, rules };
}

function repo(empty: boolean, publish: SyncRepo["publish"] = vi.fn(async () => true)): SyncRepo {
  return { prepare: vi.fn(async () => ({ dir: "", empty })), publish };
}

function write(file: string, content: string): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content, "utf8");
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function read(file: string): string {
  return readFileSync(file, "utf8");
}

describe("三方同步", () => {
  it("首次远程为空时推送本地", async () => {
    const dirs = layout();
    const local = json({ local: true });
    write(join(dirs.agentDir, "keybindings.json"), local);
    const mock = repo(true);
    const report = await runSync(config([{ path: "keybindings.json" }]), { ...dirs, repo: mock, now });
    expect(report.pushed).toEqual(["keybindings.json"]);
    expect(read(join(dirs.syncDir, "repo", "taropi", "keybindings.json"))).toBe(local);
    expect(loadSyncState(config([]).repo!, join(dirs.syncDir, "state.json")).bases["keybindings.json"]).toBe(hashText(local));
    expect(mock.publish).toHaveBeenCalledOnce();
  });

  it("只写入 taropi 目录，不改同级组件", async () => {
    const dirs = layout();
    write(join(dirs.agentDir, "keybindings.json"), "local\n");
    write(join(dirs.syncDir, "repo", "other", "config.json"), "keep\n");
    await runSync(config([{ path: "keybindings.json" }]), { ...dirs, repo: repo(true), now });
    expect(read(join(dirs.syncDir, "repo", "taropi", "keybindings.json"))).toBe("local\n");
    expect(read(join(dirs.syncDir, "repo", "other", "config.json"))).toBe("keep\n");
  });

  it("首次远程非空时远程优先并备份本地", async () => {
    const dirs = layout();
    write(join(dirs.agentDir, "keybindings.json"), "local\n");
    write(join(dirs.syncDir, "repo", "taropi", "keybindings.json"), "remote\n");
    const report = await runSync(config([{ path: "keybindings.json" }]), { ...dirs, repo: repo(false), now });
    expect(report.pulled).toEqual(["keybindings.json"]);
    expect(read(join(dirs.agentDir, "keybindings.json"))).toBe("remote\n");
    expect(report.backups).toHaveLength(1);
    expect(read(report.backups[0]!)).toBe("local\n");
  });

  it("只有本地改动时推送，只有远程改动时拉取", async () => {
    const dirs = layout();
    write(join(dirs.agentDir, "changed.json"), "local-new\n");
    write(join(dirs.syncDir, "repo", "taropi", "changed.json"), "base\n");
    write(join(dirs.agentDir, "incoming.json"), "base\n");
    write(join(dirs.syncDir, "repo", "taropi", "incoming.json"), "remote-new\n");
    saveSyncState({ version: 1, repo: config([]).repo!, bases: { "changed.json": hashText("base\n"), "incoming.json": hashText("base\n") } }, join(dirs.syncDir, "state.json"));
    const report = await runSync(config([{ path: "changed.json" }, { path: "incoming.json" }]), { ...dirs, repo: repo(false), now });
    expect(report.pushed).toEqual(["changed.json"]);
    expect(report.pulled).toEqual(["incoming.json"]);
    expect(read(join(dirs.agentDir, "incoming.json"))).toBe("remote-new\n");
    expect(report.backups).toEqual([]);
  });

  it("两边都改时远程优先并备份", async () => {
    const dirs = layout();
    write(join(dirs.agentDir, "keybindings.json"), "local-new\n");
    write(join(dirs.syncDir, "repo", "taropi", "keybindings.json"), "remote-new\n");
    saveSyncState({ version: 1, repo: config([]).repo!, bases: { "keybindings.json": hashText("base\n") } }, join(dirs.syncDir, "state.json"));
    const report = await runSync(config([{ path: "keybindings.json" }]), { ...dirs, repo: repo(false), now });
    expect(report.pulled).toEqual(["keybindings.json"]);
    expect(read(join(dirs.agentDir, "keybindings.json"))).toBe("remote-new\n");
    expect(read(report.backups[0]!)).toBe("local-new\n");
  });

  it("内容一致时只更新基线，不推送", async () => {
    const dirs = layout();
    write(join(dirs.agentDir, "keybindings.json"), "same\n");
    write(join(dirs.syncDir, "repo", "taropi", "keybindings.json"), "same\n");
    const mock = repo(false);
    const report = await runSync(config([{ path: "keybindings.json" }]), { ...dirs, repo: mock, now });
    expect(report).toMatchObject({ pulled: [], pushed: [], backups: [], errors: [] });
    expect(mock.publish).not.toHaveBeenCalled();
    expect(loadSyncState(config([]).repo!, join(dirs.syncDir, "state.json")).bases["keybindings.json"]).toBe(hashText("same\n"));
  });

  it("推送失败时不更新推送基线，下次仍识别为本地改动", async () => {
    const dirs = layout();
    write(join(dirs.agentDir, "keybindings.json"), "local-new\n");
    write(join(dirs.syncDir, "repo", "taropi", "keybindings.json"), "base\n");
    const repoName = config([]).repo!;
    saveSyncState({ version: 1, repo: repoName, bases: { "keybindings.json": hashText("base\n") } }, join(dirs.syncDir, "state.json"));
    const failing = repo(false, vi.fn(async () => { throw new Error("push rejected"); }));
    const report = await runSync(config([{ path: "keybindings.json" }]), { ...dirs, repo: failing, now });
    expect(report.pushed).toEqual([]);
    expect(report.errors[0]).toContain("push rejected");
    expect(loadSyncState(repoName, join(dirs.syncDir, "state.json")).bases["keybindings.json"]).toBe(hashText("base\n"));
  });

  it("单条规则损坏时其余规则继续", async () => {
    const dirs = layout();
    write(join(dirs.agentDir, "settings.json"), "{broken");
    write(join(dirs.agentDir, "keybindings.json"), "ok\n");
    const report = await runSync(config([{ path: "settings.json", keys: ["theme"] }, { path: "keybindings.json" }]), { ...dirs, repo: repo(true), now });
    expect(report.errors[0]).toContain("settings.json");
    expect(report.pushed).toEqual(["keybindings.json"]);
  });

  it("键规则拉取不影响 settings 的其他字段", async () => {
    const dirs = layout();
    write(join(dirs.agentDir, "settings.json"), json({ packages: ["keep"], theme: "light" }));
    write(join(dirs.syncDir, "repo", "taropi", "settings.json"), json({ theme: "dark" }));
    saveSyncState({ version: 1, repo: config([]).repo!, bases: { "settings.json": hashText(json({ theme: "light" })) } }, join(dirs.syncDir, "state.json"));
    const report = await runSync(config([{ path: "settings.json", keys: ["theme"] }]), { ...dirs, repo: repo(false), now });
    expect(report.pulled).toEqual(["settings.json"]);
    expect(JSON.parse(read(join(dirs.agentDir, "settings.json")))).toEqual({ packages: ["keep"], theme: "dark" });
  });
});

describe("启动自动同步", () => {
  it.each(["reload", "resume"] as const)("%s 后跳过迟到通知，并释放同步锁", async (reason) => {
    const dirs = layout();
    saveSyncConfig(config([{ path: "keybindings.json" }]), join(dirs.syncDir, "config.json"));
    write(join(dirs.syncDir, "repo", "taropi", "keybindings.json"), "remote\n");
    vi.spyOn(syncConfig, "getSyncDirectory").mockReturnValue(dirs.syncDir);
    vi.spyOn(syncConfig, "getAgentDirectory").mockReturnValue(dirs.agentDir);
    type Prepared = Awaited<ReturnType<SyncRepo["prepare"]>>;
    let ready!: (value: Prepared) => void;
    let fail!: (error: Error) => void;
    const preparing = new Promise<Prepared>((resolve, reject) => { ready = resolve; fail = reject; });
    vi.spyOn(syncGit, "createGitRepo").mockReturnValue({ ...repo(false), prepare: () => preparing });
    const on = vi.fn();
    registerTaroSync({ on, registerCommand: vi.fn() } as unknown as ExtensionAPI);
    const handler = (event: string) => on.mock.calls.find(([name]) => name === event)![1];
    const hasUI = vi.fn(() => { throw new Error("stale ctx"); });
    const ctx = { get hasUI() { return hasUI(); } } satisfies Pick<ExtensionContext, "hasUI">;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    handler("session_start")({ reason: "startup" }, ctx);
    expect(() => mkdirSync(join(dirs.syncDir, "repo.lock"))).toThrow();
    handler("session_shutdown")({ reason }, ctx);
    if (reason === "resume") fail(new Error("fetch failed"));
    else ready({ dir: "", empty: false });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(hasUI).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(() => mkdirSync(join(dirs.syncDir, "repo.lock"))).not.toThrow();
    if (reason === "reload") expect(read(join(dirs.agentDir, "keybindings.json"))).toBe("remote\n");
  });

  it("未配置仓库或关闭自动同步时直接返回", async () => {
    const dirs = layout();
    saveSyncConfig({ version: 1, autoSync: true, rules: [] }, join(dirs.syncDir, "config.json"));
    const notify = vi.fn();
    await runAutoSync(notify, dirs);
    expect(notify).not.toHaveBeenCalled();

    saveSyncConfig(config([], false), join(dirs.syncDir, "config.json"));
    await runAutoSync(notify, dirs);
    expect(notify).not.toHaveBeenCalled();
  });

  it("锁被占用时跳过", async () => {
    const dirs = layout();
    saveSyncConfig(config([{ path: "keybindings.json" }]), join(dirs.syncDir, "config.json"));
    mkdirSync(join(dirs.syncDir, "repo.lock"));
    const publish = vi.fn(async () => true);
    await runAutoSync(vi.fn(), { ...dirs, repo: repo(true, publish) });
    expect(publish).not.toHaveBeenCalled();
  });

  it("拉取时提示 reload，无变化不通知", async () => {
    const dirs = layout();
    write(join(dirs.syncDir, "repo", "taropi", "keybindings.json"), "remote\n");
    saveSyncConfig(config([{ path: "keybindings.json" }]), join(dirs.syncDir, "config.json"));
    const notify = vi.fn();
    await runAutoSync(notify, { ...dirs, repo: repo(false), now });
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("执行 /reload 生效"), "info");

    notify.mockClear();
    await runAutoSync(notify, { ...dirs, repo: repo(false), now });
    expect(notify).not.toHaveBeenCalled();
  });
});
