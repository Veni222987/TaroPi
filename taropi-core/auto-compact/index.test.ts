import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hudTheme } from "taropi-hud/theme";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAutoCompact } from "./index.ts";
import { readActiveSessionIds } from "./liveness.ts";
import { claimSessionForScanner } from "./ownership.ts";
import { readRegistryEntry, writeRegistryEntry } from "./registry.ts";
import { AUTO_COMPACT_ENTRY } from "./types.ts";

const hud = vi.hoisted(() => {
  const clients = new Map<unknown, {
    provider?: { render: (state: unknown, theme: unknown, width: number) => string[] };
    render: ReturnType<typeof vi.fn>;
  }>();
  return {
    bind(owner: unknown) {
      const current = { provider: undefined as { render: (state: unknown, theme: unknown, width: number) => string[] } | undefined, render: vi.fn() };
      clients.set(owner, current);
      return {
        register: (provider: { render: (state: unknown, theme: unknown, width: number) => string[] }) => {
          current.provider = provider;
          return { refresh: vi.fn(), render: vi.fn(), unregister: vi.fn() };
        },
        render: () => current.render(),
      };
    },
    of(owner: unknown) {
      return clients.get(owner);
    },
  };
});

vi.mock("./compactor.ts", () => ({ compactUsingCuprum: vi.fn(async () => ({ compaction: { summary: "cu" } })) }));
vi.mock("taropi-hud/api", () => ({
  createHudClient: (owner: unknown) => hud.bind(owner),
}));

const offline = vi.hoisted(() => ({
  ensureCron: vi.fn(async () => ({ status: "created" as const })),
  cronInstalled: vi.fn(async () => true),
  removeCron: vi.fn(async () => ({ status: "removed" as const })),
}));

vi.mock("./crontab.ts", () => ({
  ensureScannerCron: offline.ensureCron,
  hasScannerCron: offline.cronInstalled,
  removeScannerCron: offline.removeCron,
}));

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Command = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

function visible(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function hudText(owner: unknown): string {
  const provider = hud.of(owner)?.provider;
  if (!provider) return "";
  return visible(provider.render({ value: undefined, status: "idle" }, hudTheme, 67).join("\n"));
}

function setup() {
  const hooks = new Map<string, Handler>();
  const commands = new Map<string, Command>();
  const appendEntry = vi.fn();
  const api = {
    appendEntry,
    registerCommand: vi.fn((name: string, registered: { handler: Command }) => {
      commands.set(name, registered.handler);
    }),
    on: vi.fn((event: string, handler: Handler) => {
      hooks.set(event, handler);
    }),
  };
  registerAutoCompact(api as unknown as ExtensionAPI);
  const client = hud.of(api);
  const notify = vi.fn();
  const custom = vi.fn(async (): Promise<unknown> => null);
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: { notify, custom },
    isIdle: () => true,
    hasPendingMessages: () => false,
    compact: vi.fn(),
    shutdown: vi.fn(),
    sessionManager: {
      getBranch: () => [],
      getSessionId: () => "sess-1",
      getCwd: () => "/work/a",
      getSessionFile: () => "/sessions/a.jsonl",
    },
  } as unknown as ExtensionCommandContext;
  onShutdown.push(async () => { await hooks.get("session_shutdown")?.({}, ctx); });
  return { hooks, command: commands.get("auto-compact")!, cronCommand: commands.get("auto-compact-cron")!, appendEntry, notify, custom, ctx, client, api };
}

let agentDir: string;
let runtimeDir: string;
const onShutdown: (() => Promise<void>)[] = [];

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), "taropi-index-agent-"));
  runtimeDir = await mkdtemp(join(tmpdir(), "taropi-index-runtime-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("XDG_RUNTIME_DIR", runtimeDir);
});

afterEach(async () => {
  await Promise.all(onShutdown.splice(0).map((shutdown) => shutdown()));
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(agentDir, { recursive: true, force: true });
  await rm(runtimeDir, { recursive: true, force: true });
});

describe("/auto-compact 注册", () => {
  it("打开面板后把编辑结果写入当前会话", async () => {
    const harness = setup();
    harness.custom.mockResolvedValueOnce([{ id: "new", enabled: true, type: "idle", value: 30, unit: "m" }]);
    await harness.command("", harness.ctx);
    expect(harness.appendEntry).toHaveBeenCalledWith(AUTO_COMPACT_ENTRY, {
      rules: [{ id: "new", enabled: true, type: "idle", value: 30, unit: "m" }],
    });
    expect(harness.notify).toHaveBeenCalledWith(expect.stringContaining("已保存"), "info");
  });

  it("恢复已有记录，clear 清空，无界面只显示状态", async () => {
    const harness = setup();
    harness.ctx.sessionManager.getBranch = () => [{ type: "custom", customType: AUTO_COMPACT_ENTRY, data: { rules: [{ id: "old", enabled: true, type: "cron", cron: "0 3 * * *" }] } }] as never;
    await harness.hooks.get("session_start")!({}, harness.ctx);
    await harness.command("status", harness.ctx);
    expect(harness.notify).toHaveBeenCalledWith(expect.stringContaining("cron 0 3 * * *"), "info");
    await harness.command("clear", harness.ctx);
    expect(harness.appendEntry).toHaveBeenLastCalledWith(AUTO_COMPACT_ENTRY, { rules: [] });
    harness.ctx.hasUI = false;
    await harness.command("", harness.ctx);
    expect(harness.custom).not.toHaveBeenCalled();
  });

  it("HUD 显示策略、上次压缩时间和当前分支次数", async () => {
    const harness = setup();
    const at = new Date();
    harness.ctx.sessionManager.getBranch = () => [
      { type: "custom", customType: AUTO_COMPACT_ENTRY, data: { rules: [{ id: "idle", enabled: true, type: "idle", value: 1, unit: "h" }] } },
      { type: "compaction", timestamp: at.toISOString() },
    ] as never;
    await harness.hooks.get("session_start")!({}, harness.ctx);
    const clock = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
    expect(hudText(harness.api)).toBe(`🗜 auto-compact 上次 ${clock} · 压缩 1 次 · 闲置 1h`);

    const fresh = setup();
    fresh.ctx.sessionManager.getBranch = () => [{ type: "compaction", timestamp: new Date(2020, 10, 2, 14, 32).toISOString() }] as never;
    await fresh.hooks.get("session_start")!({}, fresh.ctx);
    expect(hudText(fresh.api)).toBe("🗜 auto-compact 上次 11-02 14:32 · 压缩 1 次 · 无策略");
  });

  it("切换分支后更新压缩次数，失败的压缩不计数", async () => {
    const harness = setup();
    const initial = [{ type: "compaction", timestamp: new Date().toISOString() }];
    const switched = [
      { type: "compaction", timestamp: new Date(2020, 0, 2, 8, 1).toISOString() },
      { type: "compaction", timestamp: new Date(2020, 0, 2, 9, 2).toISOString() },
    ];
    let branch = initial;
    harness.ctx.sessionManager.getBranch = (() => branch) as never;
    await harness.hooks.get("session_start")!({}, harness.ctx);
    expect(hudText(harness.api)).toContain("无策略");
    expect(hudText(harness.api)).toContain("压缩 1 次");

    await harness.hooks.get("session_compact_failed")!({}, harness.ctx);
    expect(hudText(harness.api)).toContain("压缩 1 次");

    branch = switched;
    await harness.hooks.get("session_tree")!({}, harness.ctx);
    expect(hudText(harness.api)).toBe("🗜 auto-compact 上次 01-02 09:02 · 压缩 2 次 · 无策略");
    expect(harness.client?.render).toHaveBeenCalled();

    branch = [...switched, { type: "compaction", timestamp: new Date(2020, 0, 3, 10, 3).toISOString() }];
    await harness.hooks.get("session_compact")!({}, harness.ctx);
    expect(hudText(harness.api)).toContain("压缩 3 次");
    expect(hudText(harness.api)).toContain("上次 01-03 10:03");
  });

  it("所有压缩请求都交给铜牌模型，关闭时停止计时", async () => {
    vi.useFakeTimers();
    const { compactUsingCuprum } = await import("./compactor.ts");
    const harness = setup();
    await harness.command("", { ...harness.ctx, mode: "print" } as ExtensionCommandContext);
    const before = harness.hooks.get("session_before_compact")!;
    await before({ signal: new AbortController().signal }, harness.ctx);
    expect(compactUsingCuprum).toHaveBeenCalledWith(expect.objectContaining({ signal: expect.any(AbortSignal) }), harness.ctx);
    harness.hooks.get("session_shutdown")!({}, harness.ctx);
    expect(harness.ctx.compact).not.toHaveBeenCalled();
  });

  it("启动时把策略写入离线注册表并安装 cron", async () => {
    const harness = setup();
    harness.ctx.sessionManager.getBranch = () => [
      { type: "custom", customType: AUTO_COMPACT_ENTRY, data: { rules: [{ id: "every", enabled: true, type: "every", value: 30, unit: "m" }] } },
    ] as never;
    await harness.hooks.get("session_start")!({}, harness.ctx);
    await vi.waitFor(async () => {
      expect(await readRegistryEntry("sess-1")).toBeDefined();
    });
    expect(offline.ensureCron).toHaveBeenCalled();
    harness.hooks.get("session_shutdown")!({}, harness.ctx);
  });

  it("clear 后从注册表移除，压缩完成推进下一次时间", async () => {
    const harness = setup();
    harness.ctx.sessionManager.getBranch = () => [
      { type: "custom", customType: AUTO_COMPACT_ENTRY, data: { rules: [{ id: "every", enabled: true, type: "every", value: 30, unit: "m" }] } },
    ] as never;
    await harness.hooks.get("session_start")!({}, harness.ctx);
    await vi.waitFor(async () => expect(await readRegistryEntry("sess-1")).toBeDefined());
    const before = (await readRegistryEntry("sess-1"))!.rules[0]!.nextAt;
    await harness.hooks.get("session_compact")!({}, harness.ctx);
    await vi.waitFor(async () => {
      expect((await readRegistryEntry("sess-1"))!.rules[0]!.nextAt).not.toBe(before);
    });
    await harness.command("clear", harness.ctx);
    await vi.waitFor(async () => expect(await readRegistryEntry("sess-1")).toBeUndefined());
    harness.hooks.get("session_shutdown")!({}, harness.ctx);
  });

  it("对话结束→关闭→重开→reload，按原截止时间压缩并清除倒计时", async () => {
    vi.useFakeTimers();
    const rule = { id: "idle", enabled: true, type: "idle", value: 30, unit: "m" };
    const entries = [{ type: "custom", customType: AUTO_COMPACT_ENTRY, data: { rules: [rule] } }] as never;
    const first = setup();
    first.ctx.sessionManager.getBranch = () => entries;
    await first.hooks.get("session_start")!({ reason: "startup" }, first.ctx);
    await first.hooks.get("agent_start")!({}, first.ctx);
    expect((await readRegistryEntry("sess-1"))?.rules[0]?.nextAt).toBeNull();
    const settledAt = Date.now();
    await first.hooks.get("agent_settled")!({}, first.ctx);
    const dueAt = settledAt + 30 * 60_000;
    expect((await readRegistryEntry("sess-1"))?.rules[0]?.nextAt).toBe(dueAt);
    await first.hooks.get("session_shutdown")!({ reason: "quit" }, first.ctx);
    expect((await readActiveSessionIds()).has("sess-1")).toBe(false);

    const resumed = setup();
    resumed.ctx.sessionManager.getBranch = () => entries;
    vi.setSystemTime(dueAt - 14 * 60_000);
    await resumed.hooks.get("session_start")!({ reason: "resume" }, resumed.ctx);
    expect((await readActiveSessionIds()).has("sess-1")).toBe(true);
    vi.advanceTimersByTime(14 * 60_000 - 1);
    expect(resumed.ctx.compact).not.toHaveBeenCalled();
    await resumed.hooks.get("session_shutdown")!({ reason: "reload" }, resumed.ctx);

    vi.setSystemTime(dueAt + 1);
    await resumed.hooks.get("session_start")!({ reason: "reload" }, resumed.ctx);
    expect(await readRegistryEntry("sess-1")).toMatchObject({ lastActiveAt: settledAt, rules: [{ ...rule, nextAt: dueAt }] });
    vi.advanceTimersByTime(1);
    expect(resumed.ctx.compact).toHaveBeenCalledOnce();
    await resumed.hooks.get("session_compact")!({}, resumed.ctx);
    expect((await readRegistryEntry("sess-1"))?.rules[0]?.nextAt).toBeNull();
  });

  it("离线扫描先取得归属时，打开请求不再压缩或接受对话", async () => {
    const harness = setup();
    const release = await claimSessionForScanner("sess-1");
    expect(release).toBeTypeOf("function");
    try {
      await harness.hooks.get("session_start")!({}, harness.ctx);
      expect(harness.ctx.shutdown).toHaveBeenCalledOnce();
      expect(harness.notify).toHaveBeenCalledWith(expect.stringContaining("正在离线压缩"), "warning");
      expect(harness.hooks.get("input")!({}, harness.ctx)).toEqual({ action: "handled" });
      expect(harness.ctx.compact).not.toHaveBeenCalled();
      expect(await readRegistryEntry("sess-1")).toBeUndefined();
    } finally {
      await release?.();
    }
  });

  it("离线 RPC 不恢复倒计时或写心跳，保留铜牌压缩钩子", async () => {
    vi.useFakeTimers();
    vi.stubEnv("TAROPI_OFFLINE_COMPACT_RUNNER", "1");
    const { compactUsingCuprum } = await import("./compactor.ts");
    const harness = setup();
    harness.ctx.mode = "rpc";
    const rules = [{ id: "idle", enabled: true, type: "idle" as const, value: 1, unit: "m" as const, nextAt: Date.now() - 1 }];
    await writeRegistryEntry({ version: 1, sessionId: "sess-1", cwd: "/work/a", updatedAt: Date.now(), rules });
    harness.ctx.sessionManager.getBranch = () => [{ type: "custom", customType: AUTO_COMPACT_ENTRY, data: { rules } }] as never;
    await harness.hooks.get("session_start")!({}, harness.ctx);
    vi.advanceTimersByTime(60_000);
    expect(harness.ctx.compact).not.toHaveBeenCalled();
    expect(await readActiveSessionIds()).toEqual(new Set());
    const event = { signal: new AbortController().signal };
    expect(await harness.hooks.get("session_before_compact")!(event, harness.ctx)).toEqual({ compaction: { summary: "cu" } });
    expect(compactUsingCuprum).toHaveBeenCalledWith(event, harness.ctx);
    await harness.hooks.get("session_compact")!({}, harness.ctx);
    expect((await readRegistryEntry("sess-1"))?.rules).toEqual(rules);
  });

  it("/auto-compact-cron 显示状态并支持 remove", async () => {
    const harness = setup();
    await harness.cronCommand("status", harness.ctx);
    expect(harness.notify).toHaveBeenCalledWith(expect.stringContaining("离线压缩扫描任务"), "info");
    await harness.cronCommand("remove", harness.ctx);
    expect(offline.removeCron).toHaveBeenCalled();
    expect(harness.notify).toHaveBeenCalledWith(expect.stringContaining("已移除"), "info");
    await harness.cronCommand("oops", harness.ctx);
    expect(harness.notify).toHaveBeenCalledWith(expect.stringContaining("用法"), "warning");
  });
});
