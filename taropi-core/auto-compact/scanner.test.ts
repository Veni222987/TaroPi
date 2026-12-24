import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getScannerLogPath } from "./crontab.ts";
import { claimSessionForScanner, isOfflineCompacting } from "./ownership.ts";
import { buildRegistryRules, getRegistryDirectory, readRegistryEntry, writeRegistryEntry, type RegistryEntry } from "./registry.ts";
import { acquireScannerLock, compactSessionOffline, planDueEntries, rotateScannerLog, runScannerOnce } from "./scanner.ts";
import type { AutoCompactRule } from "./types.ts";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const now = new Date(2026, 10, 5, 12, 0, 0).getTime();
const every: AutoCompactRule = { id: "e", enabled: true, type: "every", value: 30, unit: "m" };

let agentDir: string;

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), "taropi-scanner-test-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(spawn).mockReset();
  await rm(agentDir, { recursive: true, force: true });
});

function entry(sessionId: string, dueOffset: number, rules: AutoCompactRule[] = [every]): RegistryEntry {
  const base = buildRegistryRules(rules, now);
  return {
    version: 1,
    sessionId,
    cwd: "/work/a",
    updatedAt: now,
    rules: base.map((rule) => ({ ...rule, nextAt: rule.type === "idle" ? null : now + dueOffset })),
  };
}

interface FakeChild extends EventEmitter {
  stdout: EventEmitter & { setEncoding: (encoding: string) => void };
  stderr: EventEmitter & { setEncoding: (encoding: string) => void };
  stdin: EventEmitter & { write: (chunk: string) => void; end: () => void };
  kill: ReturnType<typeof vi.fn>;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
  child.kill = vi.fn();
  return child;
}

describe("离线扫描挑选", () => {
  it("只选到期且无活动进程的会话，按到期时间升序", () => {
    const entries = [entry("a", 60_000), entry("b", -1_000), entry("c", -5_000), entry("d", 0)];
    const planned = planDueEntries(entries, now, new Set(["c"]));
    expect(planned.map((item) => item.sessionId)).toEqual(["b", "d"]);
  });

  it("停用规则与未武装的闲置策略不产生候选", () => {
    const disabled: AutoCompactRule = { id: "off", enabled: false, type: "every", value: 1, unit: "m" };
    const idle: AutoCompactRule = { id: "i", enabled: true, type: "idle", value: 1, unit: "h" };
    expect(planDueEntries([entry("a", -1_000, [disabled])], now, new Set())).toEqual([]);
    expect(planDueEntries([entry("b", -1_000, [idle])], now, new Set())).toEqual([]);
  });
});

describe("拉起离线压缩", () => {
  it("cron 的 PATH 找不到 node 时，RPC 子进程仍能用扫描器的 Node 启动", async () => {
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(spawn).mockImplementation(actual.spawn);
    vi.stubEnv("PATH", agentDir);
    const piBinary = join(agentDir, "fake-pi");
    await writeFile(piBinary, `#!/usr/bin/env node
process.stdin.once("data", (data) => {
  const { type } = JSON.parse(data.toString());
  console.log(JSON.stringify({ type: "response", command: type, success: process.execPath === ${JSON.stringify(process.execPath)} }));
});
`, { mode: 0o700 });
    await expect(compactSessionOffline({ sessionId: "sess-1", cwd: agentDir, dueAt: now }, { piBinary, timeoutMs: 2_000 }))
      .resolves.toEqual({ sessionId: "sess-1", status: "compacted" });
  });
  it("以会话目录拉起 rpc 并要求压缩", async () => {
    const child = fakeChild();
    vi.mocked(spawn).mockReturnValue(child as never);
    const promise = compactSessionOffline({ sessionId: "sess-1", cwd: "/work/a", dueAt: now }, { piBinary: "/fake/pi" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(spawn).toHaveBeenCalledWith("/fake/pi", ["--session", "sess-1", "--mode", "rpc"], {
      cwd: "/work/a", stdio: ["pipe", "pipe", "pipe"], env: expect.objectContaining({ TAROPI_OFFLINE_COMPACT_RUNNER: "1" }),
    });
    expect(child.stdin.write).toHaveBeenCalledWith(`${JSON.stringify({ type: "compact" })}\n`);
    expect(child.stdin.end).not.toHaveBeenCalled();
    const exited = vi.fn();
    void promise.then(exited);
    child.stdout.emit("data", `${JSON.stringify({ type: "response", command: "compact", success: true })}\n`);
    await Promise.resolve();
    expect(exited).not.toHaveBeenCalled();
    child.emit("close", 0);
    await expect(promise).resolves.toEqual({ sessionId: "sess-1", status: "compacted" });
    expect(child.stdin.end).toHaveBeenCalled();
  });

  it("压缩失败与进程异常退出都会返回 failed", async () => {
    const failing = fakeChild();
    vi.mocked(spawn).mockReturnValue(failing as never);
    const first = compactSessionOffline({ sessionId: "sess-1", cwd: "/work/a", dueAt: now });
    await new Promise((resolve) => setTimeout(resolve, 0));
    failing.stdout.emit("data", `${JSON.stringify({ type: "response", command: "compact", success: false, error: "Nothing to compact" })}\n`);
    failing.emit("close", 0);
    await expect(first).resolves.toEqual({ sessionId: "sess-1", status: "failed", message: "Nothing to compact" });

    const crashed = fakeChild();
    vi.mocked(spawn).mockReturnValue(crashed as never);
    const second = compactSessionOffline({ sessionId: "sess-2", cwd: "/work/a", dueAt: now });
    await new Promise((resolve) => setTimeout(resolve, 0));
    crashed.emit("close", 2);
    await expect(second).resolves.toEqual({ sessionId: "sess-2", status: "failed", message: "pi 退出码 2" });
  });

  it("超时后杀掉子进程并返回 timeout", async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    vi.mocked(spawn).mockReturnValue(child as never);
    const promise = compactSessionOffline({ sessionId: "sess-1", cwd: "/work/a", dueAt: now }, { timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    child.emit("close", null);
    await expect(promise).resolves.toMatchObject({ status: "timeout" });
    vi.useRealTimers();
  });
});

describe("扫描一轮", () => {
  it("清理停用条目并逐个拉起到期会话", async () => {
    await writeRegistryEntry(entry("due", -1_000));
    await writeRegistryEntry(entry("future", 60_000));
    await writeRegistryEntry(entry("off", -1_000, [{ id: "x", enabled: false, type: "every", value: 1, unit: "m" }]));
    const spawnCompact = vi.fn(async (candidate: { sessionId: string }) => ({ sessionId: candidate.sessionId, status: "compacted" as const }));
    const logs: string[] = [];
    const results = await runScannerOnce({ now, activeSessionIds: new Set(), spawnCompact, log: (message) => logs.push(message) });
    expect(results).toEqual([{ sessionId: "due", status: "compacted" }]);
    expect(spawnCompact).toHaveBeenCalledOnce();
    expect(logs.some((line) => line.includes("due compacted"))).toBe(true);
  });

  it("占用同一会话是原子的，并保留到 RPC 结束", async () => {
    await writeRegistryEntry(entry("due", -1_000));
    const spawnCompact = vi.fn(async () => {
      expect(await isOfflineCompacting("due")).toBe(true);
      expect(await claimSessionForScanner("due")).toBeUndefined();
      return { sessionId: "due", status: "compacted" as const };
    });
    await runScannerOnce({ now, activeSessionIds: new Set(), spawnCompact });
    expect(spawnCompact).toHaveBeenCalledOnce();
    expect(await isOfflineCompacting("due")).toBe(false);

    const claims = await Promise.all([claimSessionForScanner("due"), claimSessionForScanner("due")]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    await Promise.all(claims.map((claim) => claim?.()));
  });

  it("活跃会话被跳过，失败的条目也推进到下一周期", async () => {
    await writeRegistryEntry(entry("busy", -1_000));
    await writeRegistryEntry(entry("broken", -2_000));
    const spawnCompact = vi.fn(async (candidate: { sessionId: string }) => ({ sessionId: candidate.sessionId, status: "failed" as const, message: "boom" }));
    const first = await runScannerOnce({ now, activeSessionIds: new Set(["busy"]), spawnCompact });
    expect(first.map((item) => item.sessionId)).toEqual(["broken"]);
    const second = await runScannerOnce({ now, activeSessionIds: new Set(), spawnCompact });
    expect(second.map((item) => item.sessionId)).toEqual(["busy"]);
    const third = await runScannerOnce({ now, activeSessionIds: new Set(), spawnCompact });
    expect(third).toEqual([]);
  });

  it.each([
    { status: "compacted", message: undefined },
    { status: "failed", message: "Nothing to compact (session too small)" },
    { status: "failed", message: "Already compacted" },
  ] as const)("超时进入退避，收到 $status / $message 后清零", async (result) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 7_000);
    const idle: AutoCompactRule = { id: "i", enabled: true, type: "idle", value: 1, unit: "h" };
    const nextAt = now - 1;
    await writeRegistryEntry({ ...entry("due", -1), rules: [{ ...idle, nextAt }, { ...every, nextAt }] });
    const spawnCompact = vi.fn(async () => ({ sessionId: "due", status: "timeout" as const, message: "超时" }));
    const deps = { activeSessionIds: new Set<string>(), spawnCompact };
    expect(await runScannerOnce(deps)).toHaveLength(1);
    const retryAt = now + 60_000;
    expect(await readRegistryEntry("due")).toMatchObject({
      rules: [{ ...idle, nextAt }, { ...every, nextAt: now + 7_000 + 30 * 60_000 }],
      failure: { count: 1, lastAt: now + 7_000, retryAt, reason: "超时" },
    });
    clock.mockReturnValue(retryAt - 1);
    expect(await runScannerOnce(deps)).toEqual([]);
    expect(spawnCompact).toHaveBeenCalledOnce();

    clock.mockReturnValue(retryAt);
    expect(await runScannerOnce({ ...deps, spawnCompact: async () => ({ sessionId: "due", ...result }) })).toHaveLength(1);
    const updated = await readRegistryEntry("due");
    expect(updated?.rules.map((rule) => rule.nextAt)).toEqual([null, retryAt + 30 * 60_000]);
    expect(updated?.failure).toBeUndefined();
  });

  it("RPC 运行时其他进程更新的注册表不会被失败结果覆盖", async () => {
    const previous = entry("due", -1_000);
    await writeRegistryEntry(previous);
    const updated = { ...previous, updatedAt: now + 1 };
    const spawnCompact = vi.fn(async () => {
      await writeRegistryEntry(updated);
      return { sessionId: "due", status: "failed" as const, message: "boom" };
    });
    await runScannerOnce({ now, activeSessionIds: new Set(), spawnCompact });
    expect(await readRegistryEntry("due")).toEqual(updated);
  });

  it("离线队列逐个重查归属，已经重开的会话不再拉起 RPC", async () => {
    await writeRegistryEntry(entry("first", -2_000));
    await writeRegistryEntry(entry("reopened", -1_000));
    const active = new Set<string>();
    const spawnCompact = vi.fn(async (candidate: { sessionId: string }) => {
      active.add("reopened");
      return { sessionId: candidate.sessionId, status: "compacted" as const };
    });
    const results = await runScannerOnce({ now, readActive: async () => active, spawnCompact });
    expect(results).toEqual([{ sessionId: "first", status: "compacted" }]);
    expect((await readRegistryEntry("reopened"))?.rules[0]?.nextAt).toBe(now - 1_000);
  });

  it("成功压缩后也推进下一次时间，不会每分钟重复拉起", async () => {
    await writeRegistryEntry(entry("ok", -1_000));
    const spawnCompact = vi.fn(async (candidate: { sessionId: string }) => ({ sessionId: candidate.sessionId, status: "compacted" as const }));
    await runScannerOnce({ now, activeSessionIds: new Set(), spawnCompact });
    expect((await readRegistryEntry("ok"))?.rules[0]?.nextAt).toBeGreaterThan(now);
    expect(await runScannerOnce({ now, activeSessionIds: new Set(), spawnCompact })).toEqual([]);
  });

  it("只有闲置策略时压缩后推进为空，条目被移除", async () => {
    const idle: AutoCompactRule = { id: "i", enabled: true, type: "idle", value: 1, unit: "h" };
    await writeRegistryEntry({ ...entry("idle", 0, [idle]), rules: [{ ...idle, nextAt: now - 1 }] });
    const spawnCompact = vi.fn(async () => ({ sessionId: "idle", status: "compacted" as const }));
    await runScannerOnce({ now, activeSessionIds: new Set(), spawnCompact });
    expect(await readRegistryEntry("idle")).toBeUndefined();
  });

  it("会话文件已删除的条目被清理", async () => {
    await writeRegistryEntry({ ...entry("gone", -1_000), sessionFile: join(agentDir, "missing.jsonl") });
    const results = await runScannerOnce({ now, activeSessionIds: new Set(), spawnCompact: vi.fn() });
    expect(results).toEqual([]);
    const files = await readFile(join(getRegistryDirectory(), "sessions", "gone.json"), "utf8").catch(() => undefined);
    expect(files).toBeUndefined();
  });
});

describe("扫描日志", () => {
  it("仅在超限时轮转，且覆盖上一份旧日志", async () => {
    const log = getScannerLogPath();
    await mkdir(getRegistryDirectory(), { recursive: true });
    await writeFile(log, "current");
    await writeFile(`${log}.1`, "previous");
    await rotateScannerLog(7);
    expect(await readFile(log, "utf8")).toBe("current");
    expect(await readFile(`${log}.1`, "utf8")).toBe("previous");
    await rotateScannerLog(6);
    await expect(readFile(log, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(`${log}.1`, "utf8")).toBe("current");
    await expect(rotateScannerLog(6)).resolves.toBeUndefined();
  });

  it("轮转失败时保留当前日志并继续", async () => {
    const log = getScannerLogPath();
    await mkdir(`${log}.1`, { recursive: true });
    await writeFile(log, "current");
    await expect(rotateScannerLog(6)).resolves.toBeUndefined();
    expect(await readFile(log, "utf8")).toBe("current");
  });
});

describe("扫描锁", () => {
  it("同一时间只能有一把锁，释放后可重抢", async () => {
    await mkdir(getRegistryDirectory(), { recursive: true });
    const release = await acquireScannerLock(now);
    expect(release).toBeTypeOf("function");
    expect(await acquireScannerLock(now)).toBeUndefined();
    await release!();
    const again = await acquireScannerLock(now);
    expect(again).toBeTypeOf("function");
    await again!();
  });

  it("持有者进程已退出时旧锁可以被接管", async () => {
    await mkdir(getRegistryDirectory(), { recursive: true });
    await writeFile(join(getRegistryDirectory(), "scanner.lock"), JSON.stringify({ version: 1, pid: 999_999_999, updatedAt: now }), "utf8");
    const release = await acquireScannerLock(now);
    expect(release).toBeTypeOf("function");
    await release!();
  });
});
