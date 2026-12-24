import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionLiveness } from "./liveness.ts";
import { OfflineCompactSync, type OfflineSyncHost } from "./offline.ts";
import { listRegistryEntries, readRegistryEntry, recordRegistryFailure, writeRegistryEntry } from "./registry.ts";
import type { AutoCompactRule } from "./types.ts";

const now = new Date(2026, 10, 5, 12, 0, 0).getTime();
const every: AutoCompactRule = { id: "e", enabled: true, type: "every", value: 30, unit: "m" };
const idle: AutoCompactRule = { id: "i", enabled: true, type: "idle", value: 1, unit: "h" };

let agentDir: string;
let livenessDir: string;
const activeSyncs: OfflineCompactSync[] = [];

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), "taropi-offline-agent-"));
  livenessDir = await mkdtemp(join(tmpdir(), "taropi-offline-liveness-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});

afterEach(async () => {
  await Promise.all(activeSyncs.splice(0).map((instance) => instance.stop()));
  vi.unstubAllEnvs();
  await rm(agentDir, { recursive: true, force: true });
  await rm(livenessDir, { recursive: true, force: true });
});

function host(sessionId = "sess-1"): OfflineSyncHost {
  return {
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => "/work/a",
      getSessionFile: () => "/sessions/a.jsonl",
    },
  };
}

function sync(warn = vi.fn()) {
  const ensureCron = vi.fn(async () => ({ status: "created" as const }));
  const liveness = new SessionLiveness({ directory: livenessDir });
  const instance = new OfflineCompactSync({
    liveness,
    ensureCron,
    cronInstalled: async () => true,
    removeCron: async () => ({ status: "removed" as const }),
    warn,
    now: () => now,
  });
  activeSyncs.push(instance);
  return { instance, ensureCron, warn, liveness };
}

describe("离线同步", () => {
  it("启动时把启用策略写入注册表并安装 cron", async () => {
    const { instance, ensureCron } = sync();
    await instance.start([every, idle], host());
    const entry = await readRegistryEntry("sess-1");
    expect(entry?.cwd).toBe("/work/a");
    expect(entry?.sessionFile).toBe("/sessions/a.jsonl");
    expect(entry?.rules.find((rule) => rule.id === "e")?.nextAt).toBe(now + 30 * 60_000);
    expect(entry?.rules.find((rule) => rule.id === "i")?.nextAt).toBeNull();
    expect(entry?.lastActiveAt).toBeUndefined();
    expect(ensureCron).toHaveBeenCalled();
  });

  it("没有启用策略时不写注册表，并清掉旧条目", async () => {
    const { instance, ensureCron } = sync();
    await instance.start([every], host());
    await instance.save([{ ...every, enabled: false }], host());
    expect(await readRegistryEntry("sess-1")).toBeUndefined();
    expect(ensureCron).toHaveBeenCalledTimes(1);
  });

  it("保存策略后重算到期时间", async () => {
    const { instance } = sync();
    await instance.save([every], host());
    expect((await readRegistryEntry("sess-1"))?.rules[0]?.nextAt).toBe(now + 30 * 60_000);
  });

  it("活动后重新武装闲置策略，压缩后推进 every", async () => {
    const { instance } = sync();
    await instance.start([every, idle], host());
    await instance.recordActivity(host());
    const armed = await readRegistryEntry("sess-1");
    expect(armed?.lastActiveAt).toBe(now);
    expect(armed?.rules.find((rule) => rule.id === "i")?.nextAt).toBe(now + 3_600_000);
    expect(armed?.rules.find((rule) => rule.id === "e")?.nextAt).toBe(now + 30 * 60_000);

    await instance.recordCompacted(host());
    const advanced = await readRegistryEntry("sess-1");
    expect(advanced?.rules.find((rule) => rule.id === "e")?.nextAt).toBe(now + 30 * 60_000);
    expect(advanced?.rules.find((rule) => rule.id === "i")?.nextAt).toBeNull();
  });

  it.each([-1, 60_000])("重开保留原到期时间（相对当前 %sms），clone 只继承规则", async (offset) => {
    const { instance } = sync();
    const lastActiveAt = now + offset - 3_600_000;
    const persisted = [{ ...idle, nextAt: now + offset }];
    await writeRegistryEntry({ version: 1, sessionId: "sess-1", cwd: "/work/a", updatedAt: lastActiveAt, lastActiveAt, rules: persisted });
    expect(await instance.start([idle], host())).toEqual(persisted);
    expect((await readRegistryEntry("sess-1"))?.lastActiveAt).toBe(lastActiveAt);
    expect(await instance.start([idle], host("clone"))).toEqual([{ ...idle, nextAt: null }]);
    expect((await readRegistryEntry("sess-1"))?.rules).toEqual(persisted);
  });

  it("串行写入捕获目标与真实结束时间，不串到下一个会话", async () => {
    const { instance } = sync();
    const start = instance.start([every, idle], host());
    const armed = instance.recordActivity(host(), now - 10_000);
    const clone = instance.start([idle], host("clone"));
    await Promise.all([start, armed, clone]);
    expect((await readRegistryEntry("sess-1"))?.rules[1]?.nextAt).toBe(now - 10_000 + 3_600_000);
    expect((await readRegistryEntry("clone"))?.rules[0]?.nextAt).toBeNull();
    await instance.recordBusy(host());
    expect((await readRegistryEntry("sess-1"))?.rules.map((rule) => rule.nextAt)).toEqual([now + 30 * 60_000, null]);
    expect((await readRegistryEntry("sess-1"))?.lastActiveAt).toBe(now - 10_000);
  });

  it.each(["start", "save", "recordBusy", "recordActivity", "recordCompacted"] as const)("%s 清除离线失败记录", async (action) => {
    const { instance } = sync();
    const ctx = host();
    const nextAt = now - 1;
    const rule = action === "recordBusy" ? every : idle;
    const previous = { version: 1 as const, sessionId: "sess-1", cwd: "/work/a", updatedAt: now - 1, rules: [{ ...rule, nextAt }] };
    await writeRegistryEntry({ ...previous, failure: recordRegistryFailure(previous, "网关失败", now) });
    if (action === "start" || action === "save") await instance[action]([rule], ctx);
    else await instance[action](ctx);
    const updated = await readRegistryEntry("sess-1");
    expect(updated).toBeDefined();
    expect(updated?.failure).toBeUndefined();
    if (action === "start" || action === "recordBusy") expect(updated?.rules[0]?.nextAt).toBe(nextAt);
  });

  it("没有注册表条目时活动与压缩不报错也不创建", async () => {
    const { instance, warn } = sync();
    await instance.recordActivity(host());
    await instance.recordCompacted(host());
    expect(await listRegistryEntries()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("cron 安装失败时只告警，状态写入照常完成", async () => {
    const warn = vi.fn();
    const instance = new OfflineCompactSync({
      liveness: new SessionLiveness({ directory: livenessDir }),
      ensureCron: async () => ({ status: "failed", message: "crontab: not found" }),
      warn,
      now: () => now,
    });
    activeSyncs.push(instance);
    await instance.start([every], host());
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("crontab: not found")));
    expect(await readRegistryEntry("sess-1")).toBeDefined();
  });

  it("状态汇总 cron 与注册表，移除 cron 返回结果", async () => {
    const { instance } = sync();
    await instance.start([every], host());
    const status = await instance.status();
    expect(status.cronInstalled).toBe(true);
    expect(status.entries.map((entry) => entry.sessionId)).toEqual(["sess-1"]);
    expect((await instance.removeCronTask()).status).toBe("removed");
  });

  it("会话 id 或目录缺失时跳过写入", async () => {
    const { instance } = sync();
    await instance.start([every], { sessionManager: { getSessionId: () => "", getCwd: () => "/work/a", getSessionFile: () => undefined } });
    expect(await listRegistryEntries()).toEqual([]);
  });
});
