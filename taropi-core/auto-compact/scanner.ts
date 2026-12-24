// 离线自动压缩：纯规则挑选到期的离线会话，并拉起一个 pi 会话执行压缩。
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getScannerLogPath } from "./crontab.ts";
import { isProcessAlive, readActiveSessionIds } from "./liveness.ts";
import { claimSessionForScanner } from "./ownership.ts";
import {
  advanceRegistryRules,
  getRegistryDirectory,
  listRegistryEntries,
  nextAttemptAt,
  pruneRegistryEntries,
  readRegistryEntry,
  recordRegistryFailure,
  removeRegistryEntry,
  writeRegistryEntry,
  type RegistryEntry,
} from "./registry.ts";
import { offlineCompactEnvironment } from "./types.ts";

export const COMPACT_TIMEOUT_MS = 10 * 60 * 1000;

const MAX_LOG_BYTES = 5 * 1024 * 1024;

export interface ScannerCandidate {
  sessionId: string;
  cwd: string;
  dueAt: number;
  /** 会话文件路径；拉起时优先用它，避免会话目录变化后按 id 找不到。 */
  sessionFile?: string;
}

export interface OfflineCompactResult {
  sessionId: string;
  status: "compacted" | "skipped" | "timeout" | "failed";
  message?: string;
}

export interface ScannerDeps {
  now?: number;
  activeSessionIds?: ReadonlySet<string>;
  readActive?: () => Promise<ReadonlySet<string>>;
  spawnCompact?: (candidate: ScannerCandidate) => Promise<OfflineCompactResult>;
  log?: (message: string) => void;
}

// planDueEntries 纯规则挑出已到期、已结束退避且没有活动进程的会话。
export function planDueEntries(
  entries: readonly RegistryEntry[],
  now: number,
  activeSessionIds: ReadonlySet<string>,
): ScannerCandidate[] {
  const candidates: ScannerCandidate[] = [];
  for (const entry of entries) {
    if (activeSessionIds.has(entry.sessionId)) continue;
    const dueAt = nextAttemptAt(entry);
    if (dueAt === undefined || dueAt > now) continue;
    const candidate: ScannerCandidate = { sessionId: entry.sessionId, cwd: entry.cwd, dueAt };
    if (entry.sessionFile) candidate.sessionFile = entry.sessionFile;
    candidates.push(candidate);
  }
  return candidates.sort((left, right) => left.dueAt - right.dueAt || left.sessionId.localeCompare(right.sessionId));
}

// resolvePiBinary 返回拉起会话使用的 pi 可执行文件路径。
export function resolvePiBinary(): string | undefined {
  const override = process.env.TAROPI_PI_BIN?.trim();
  if (override) return override;
  const local = join(homedir(), ".pi", "agent", "bin", "pi");
  if (existsSync(local)) return local;
  return undefined;
}

// compactSessionOffline 在会话目录下拉起一个 RPC 会话，发送 compact 命令并等待结果。
export async function compactSessionOffline(
  candidate: ScannerCandidate,
  options: { piBinary?: string; timeoutMs?: number; sessionFile?: string } = {},
): Promise<OfflineCompactResult> {
  const binary = options.piBinary ?? resolvePiBinary() ?? "pi";
  const sessionTarget = options.sessionFile ?? candidate.sessionFile ?? candidate.sessionId;
  const timeoutMs = options.timeoutMs ?? COMPACT_TIMEOUT_MS;
  return new Promise((resolve) => {
    const child = spawn(binary, ["--session", sessionTarget, "--mode", "rpc"], {
      cwd: candidate.cwd,
      env: offlineCompactEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    let outcome: OfflineCompactResult | undefined;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    const stderrChunks: string[] = [];
    const finish = (result: OfflineCompactResult) => {
      if (outcome) return;
      outcome = result;
      clearTimeout(timer);
      child.stdin.end();
      child.kill("SIGTERM");
      forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
      forceKill.unref?.();
    };
    const timer = setTimeout(() => {
      finish({ sessionId: candidate.sessionId, status: "timeout", message: `超过 ${timeoutMs}ms 未完成` });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        if (!line) continue;
        const record = parseRecord(line);
        if (!record || record.type !== "response" || record.command !== "compact") continue;
        if (record.success) finish({ sessionId: candidate.sessionId, status: "compacted" });
        else finish({ sessionId: candidate.sessionId, status: "failed", message: stringField(record, "error") });
        return;
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderrChunks.length < 20) stderrChunks.push(chunk);
    });
    child.on("error", (error) => {
      finish({ sessionId: candidate.sessionId, status: "failed", message: error.message });
    });
    child.stdin.on("error", (error) => {
      finish({ sessionId: candidate.sessionId, status: "failed", message: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (forceKill) clearTimeout(forceKill);
      const message = stderrChunks.join("").trim() || `pi 退出码 ${code}`;
      // RPC 退出后扫描器才能释放会话占用；发送 SIGTERM 并不等于已经退出。
      resolve(outcome ?? { sessionId: candidate.sessionId, status: "failed", message });
    });
    // 保持 stdin 打开直到拿到结果：Pi 以关闭 stdin 作为有序退出信号，提前关闭会中断压缩。
    child.stdin.write(`${JSON.stringify({ type: "compact" })}\n`);
  });
}

// runScannerOnce 执行一轮扫描：清理失效条目、挑出到期会话、逐个拉起压缩。
export async function runScannerOnce(deps: ScannerDeps = {}): Promise<OfflineCompactResult[]> {
  const now = deps.now ?? Date.now();
  const log = deps.log ?? (() => undefined);
  await pruneRegistryEntries((entry) => keepEntry(entry));
  const entries = await listRegistryEntries();
  const readActive = deps.readActive ?? (deps.activeSessionIds ? async () => deps.activeSessionIds! : readActiveSessionIds);
  const candidates = planDueEntries(entries, now, await readActive());
  if (candidates.length === 0) {
    log(`[${new Date(now).toISOString()}] 没有到期的离线会话`);
    return [];
  }
  const spawnCompact = deps.spawnCompact ?? ((candidate) => compactSessionOffline(candidate));
  const results: OfflineCompactResult[] = [];
  for (const candidate of candidates) {
    const release = await claimSessionForScanner(candidate.sessionId);
    if (!release) continue;
    try {
      // 先声明离线占用，再重查计划和心跳，避免与同时重开的 Pi 各自认为无人执行。
      const latest = await readRegistryEntry(candidate.sessionId);
      if (!latest || !keepEntry(latest)) continue;
      const [due] = planDueEntries([latest], deps.now ?? Date.now(), await readActive());
      if (!due) continue;
      const result = await spawnCompact(due);
      results.push(result);
      log(`[${new Date().toISOString()}] ${due.sessionId} ${result.status}${result.message ? `: ${result.message}` : ""}`);
      if (result.status !== "skipped") await advanceEntry(latest, Date.now(), result);
    } finally {
      await release();
    }
  }
  return results;
}

// rotateScannerLog 超限时保留一份旧日志；cron 已打开的文件描述符仍写入旧文件。
export async function rotateScannerLog(maxBytes = MAX_LOG_BYTES): Promise<void> {
  const log = getScannerLogPath();
  const info = await stat(log).catch(() => undefined);
  if (!info?.isFile() || info.size <= maxBytes) return;
  await rename(log, `${log}.1`).catch(() => undefined);
}

// keepEntry 判断注册表条目是否仍然值得保留。
function keepEntry(entry: RegistryEntry): boolean {
  if (entry.rules.every((rule) => !rule.enabled)) return false;
  if (!entry.sessionFile) return true;
  return existsSync(entry.sessionFile);
}

// advanceEntry 推进周期规则；离线压缩失败时保留 idle 到期时间并记录退避。
async function advanceEntry(previous: RegistryEntry, now: number, result: OfflineCompactResult): Promise<void> {
  const entry = await readRegistryEntry(previous.sessionId);
  // RPC 执行期间若已有在线进程更新状态，不覆盖它的倒计时。
  if (!entry || JSON.stringify(entry) !== JSON.stringify(previous)) return;
  const consumed = result.status === "compacted"
    || (result.status === "failed" && /Already compacted|Nothing to compact/i.test(result.message ?? ""));
  const advanced = advanceRegistryRules(entry.rules, now);
  const rules = advanced.map((rule, index) => rule.type === "idle" && !consumed ? entry.rules[index]! : rule);
  if (rules.every((rule) => rule.nextAt === null)) {
    await removeRegistryEntry(entry.sessionId);
    return;
  }
  const failure = consumed ? undefined : recordRegistryFailure(entry, result.message, now);
  await writeRegistryEntry({ ...entry, rules, failure, updatedAt: now });
}

interface ScannerLock {
  version: 1;
  pid: number;
  updatedAt: number;
}

// getScannerLockPath 返回扫描器锁文件路径。
export function getScannerLockPath(): string {
  return join(getRegistryDirectory(), "scanner.lock");
}

// acquireScannerLock 抢扫描锁，已有存活进程持锁时返回 undefined。
export async function acquireScannerLock(now = Date.now()): Promise<(() => Promise<void>) | undefined> {
  const file = getScannerLockPath();
  const existing = await readLock(file);
  if (existing && isProcessAlive(existing.pid)) return undefined;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ version: 1, pid: process.pid, updatedAt: now } satisfies ScannerLock), { encoding: "utf8", mode: 0o600 });
  await rename(temporary, file);
  return async () => {
    const current = await readLock(file);
    if (current?.pid !== process.pid) return;
    await unlink(file).catch(() => undefined);
  };
}

async function readLock(file: string): Promise<ScannerLock | undefined> {
  try {
    const value = JSON.parse(await readFile(file, "utf8")) as Partial<ScannerLock>;
    if (value.version !== 1) return undefined;
    if (typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid <= 0) return undefined;
    if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) return undefined;
    return { version: 1, pid: value.pid, updatedAt: value.updatedAt };
  } catch {
    return undefined;
  }
}

function parseRecord(line: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

// isEntryPoint 判断当前模块是否作为脚本直接执行。
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

// runScannerMain 作为 cron 入口执行一轮扫描，结束后退出。
async function runScannerMain(): Promise<void> {
  const release = await acquireScannerLock();
  if (!release) {
    console.log(`[${new Date().toISOString()}] 已有扫描进程在运行，跳过本轮`);
    return;
  }
  try {
    await rotateScannerLog();
    await runScannerOnce({ log: (message) => console.log(message) });
  } finally {
    await release();
  }
}

if (isEntryPoint()) {
  runScannerMain().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
