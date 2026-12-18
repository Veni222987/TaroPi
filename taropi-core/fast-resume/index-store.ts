import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { sameFileStamp, type FastSessionRecord } from "./scanner.ts";

const VERSION = 1;
const LOCK_ATTEMPTS = 10;

interface IndexDiff {
  upserts: ReadonlyMap<string, FastSessionRecord>;
  deletes: ReadonlySet<string>;
}

// getFastResumeIndexPath 返回当前 Pi 配置目录下的本地索引路径。
export function getFastResumeIndexPath(agentDir = getAgentDir()): string {
  return join(agentDir, "taropi", "fast-resume", "index.json");
}

// loadIndex 读取可丢弃的派生缓存，损坏或不兼容时返回空索引。
export async function loadIndex(path: string): Promise<Map<string, FastSessionRecord>> {
  try {
    const data: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isObject(data) || data.version !== VERSION || !isObject(data.entries)) return new Map();
    return new Map(Object.entries(data.entries).filter((pair): pair is [string, FastSessionRecord] =>
      isAbsolute(pair[0]) && isRecord(pair[1])));
  } catch {
    return new Map();
  }
}

// mergeAndSaveIndex 对跨窗口写入加锁，重新读取最新索引后只合并本轮变更。
export async function mergeAndSaveIndex(path: string, diff: IndexDiff): Promise<void> {
  if (!diff.upserts.size && !diff.deletes.size) return;
  const lock = `${path}.lock`;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const owner = await acquireLock(lock);
    if (!owner) return;
    try {
      await mergeUnderLock(path, diff);
    } finally {
      await releaseLock(lock, owner);
    }
  } catch {
    // 索引不可写时，选择器仍使用本轮已读取的元数据。
  }
}

async function mergeUnderLock(path: string, diff: IndexDiff): Promise<void> {
  const entries = await loadIndex(path);
  let changed = false;
  await Promise.all([...diff.upserts].map(async ([file, value]) => {
    const previous = entries.get(file);
    if (previous && sameFileStamp(previous, value)) return;
    // 以实际文件版本为准，避免过期窗口覆盖新记录，也支持新文件带旧 mtime 的情况。
    const current = await stat(file).catch(() => undefined);
    if (current && sameFileStamp(current, value)) {
      entries.set(file, value);
      changed = true;
    }
  }));
  await Promise.all([...diff.deletes].map(async (file) => {
    try {
      await stat(file);
    } catch (error) {
      if (errorCode(error) === "ENOENT" && entries.delete(file)) changed = true;
    }
  }));
  if (!changed) return;
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ version: VERSION, entries: Object.fromEntries(entries) }), {
      flag: "wx", mode: 0o600,
    });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function acquireLock(path: string): Promise<string | undefined> {
  const owner = `${process.pid}-${randomUUID()}`;
  const candidate = `${path}.${owner}.tmp`;
  await mkdir(candidate, { mode: 0o700 });
  try {
    await writeFile(join(candidate, owner), "", { flag: "wx", mode: 0o600 });
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
      try {
        // 原子发布非空目录；另一个窗口不能 rename 覆盖仍持锁的目录。
        await rename(candidate, path);
        return owner;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(String(errorCode(error)))) throw error;
        await cleanAbandonedLock(path);
        await delay(25);
      }
    }
  } finally {
    await releaseLock(candidate, owner);
  }
  return undefined;
}

async function cleanAbandonedLock(path: string): Promise<void> {
  const owners = await readdir(path).catch(() => undefined);
  if (owners?.length === 0) await rmdir(path).catch(() => {});
  if (owners?.length !== 1) return;
  const owner = owners[0]!;
  const pid = /^(\d+)-[0-9a-f-]{36}$/.exec(owner)?.[1];
  if (!pid || Number(pid) <= 0) return;
  try {
    process.kill(Number(pid), 0);
  } catch (error) {
    if (errorCode(error) === "ESRCH") await releaseLock(path, owner);
  }
}

async function releaseLock(path: string, owner: string): Promise<void> {
  await unlink(join(path, owner)).catch(() => {});
  // 只移除自己的唯一标记；若竞态中新持有者已入场，非空目录不会被删除。
  await rmdir(path).catch(() => {});
}

function isRecord(value: unknown): value is FastSessionRecord {
  if (!isObject(value)) return false;
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
  const natural = (n: unknown): n is number => finite(n) && Number.isSafeInteger(n) && n >= 0;
  const hash = (s: unknown) => typeof s === "string" && /^[0-9a-f]{16}$/.test(s);
  return natural(value.size) && natural(value.scannedBytes) && value.scannedBytes === value.size &&
    natural(value.dev) && natural(value.ino) && natural(value.messageCount) &&
    [value.mtimeMs, value.ctimeMs, value.createdMs, value.activityMs].every(finite) &&
    hash(value.headHash) && hash(value.boundaryHash) && typeof value.id === "string" && !!value.id &&
    typeof value.cwd === "string" && typeof value.firstMessage === "string" &&
    (value.name === undefined || typeof value.name === "string") &&
    (value.parentSessionPath === undefined || typeof value.parentSessionPath === "string");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorCode(error: unknown): unknown {
  return isObject(error) ? error.code : undefined;
}
