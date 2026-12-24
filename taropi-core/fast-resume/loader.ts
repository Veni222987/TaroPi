import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type SessionInfo, type SessionSelectorComponent } from "@earendil-works/pi-coding-agent";
import { getFastResumeIndexPath, loadIndex, mergeAndSaveIndex } from "./index-store.ts";
import { sameFileStamp, scanSessionMetadata, toSessionInfo, type FastSessionRecord } from "./scanner.ts";

const CONCURRENCY = 16;
const PROGRESS_BATCH = 96;

type SessionListProgress = Parameters<ConstructorParameters<typeof SessionSelectorComponent>[0]>[0];

interface ListOptions {
  cwd: string;
  scope: "current" | "all";
  sessionDir?: string;
  agentDir?: string;
  onProgress?: SessionListProgress;
  signal?: AbortSignal;
  /** 当前主会话派发的子会话文件；即使位于其他目录或 worktree 也并入当前项目列表。 */
  extraPaths?: readonly string[];
}

// listFastSessions 只在打开选择器或切换浏览范围时发现文件、校验索引并更新变动项。
export async function listFastSessions(options: ListOptions): Promise<SessionInfo[]> {
  const { cwd, scope, signal, onProgress } = options;
  signal?.throwIfAborted();
  const agentDir = resolve(options.agentDir ?? getAgentDir());
  const root = join(agentDir, "sessions");
  const defaultDir = join(root, `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
  const sessionDir = options.sessionDir ? resolve(options.sessionDir) : defaultDir;
  // 扩展上下文只公开 getSessionDir；其值和默认目录相同即可沿用通常的全局范围。
  const custom = !pathsEqual(sessionDir, defaultDir);
  const indexPath = getFastResumeIndexPath(agentDir);
  const [cached, dirs] = await Promise.all([
    loadIndex(indexPath), scope === "current" || custom ? [sessionDir] : listProjectDirs(root),
  ]);
  const listings = await mapConcurrent(dirs, listSessionFiles, signal);
  const extraSet = new Set((options.extraPaths ?? []).filter(Boolean).map((file) => resolve(file)));
  const paths = [...new Set([...listings.flatMap((listing) => listing.paths), ...extraSet])];
  const snapshots = (await mapConcurrent(paths, async (path) => {
    const stats = await stat(path).catch(() => undefined);
    return stats?.isFile() ? { path, stats } : undefined;
  }, signal)).filter((entry) => entry !== undefined);
  snapshots.sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs || basename(b.path).localeCompare(basename(a.path)));

  const upserts = new Map<string, FastSessionRecord>();
  const sessions: SessionInfo[] = [];
  let loaded = 0;
  await mapConcurrent(snapshots, async ({ path, stats }, index) => {
    const previous = cached.get(path);
    const result = previous && sameFileStamp(previous, stats) ? { record: previous, cacheable: false }
      : await scanSessionMetadata(path, stats, previous, signal);
    signal?.throwIfAborted();
    if (result?.cacheable) upserts.set(path, result.record);
    if (result && (scope === "all" || extraSet.has(path) || !custom || cwdMatches(result.record.cwd, cwd))) {
      sessions.push(toSessionInfo(path, result.record));
    }
    loaded++;
    if (onProgress && (index === 0 || loaded % PROGRESS_BATCH === 0 || loaded === snapshots.length)) {
      onProgress(loaded, snapshots.length, sortSessions([...sessions]));
    }
  }, signal);

  signal?.throwIfAborted();
  const deletes = findMissingEntries(cached, paths, listings.filter((entry) => entry.complete).map((entry) => entry.dir),
    scope === "all" && !custom ? root : undefined);
  // 列表无需等待写锁。跨进程 mkdir 锁同时串行化同进程 current/all 两次写入。
  void mergeAndSaveIndex(indexPath, { upserts, deletes });
  return sortSessions(sessions);
}

async function listProjectDirs(root: string): Promise<string[]> {
  const items = await readdir(root, { withFileTypes: true }).catch(() => []);
  return items.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => join(root, entry.name));
}

async function listSessionFiles(dir: string): Promise<{ dir: string; paths: string[]; complete: boolean }> {
  try {
    const files = await readdir(dir);
    return { dir, paths: files.filter((file) => file.endsWith(".jsonl")).map((file) => join(dir, file)), complete: true };
  } catch {
    return { dir, paths: [], complete: false };
  }
}

function findMissingEntries(cached: Map<string, FastSessionRecord>, paths: string[], dirs: string[], allRoot?: string): Set<string> {
  const present = new Set(paths);
  const scannedDirs = new Set(dirs);
  const deletes = new Set<string>();
  for (const file of cached.keys()) {
    if (present.has(file)) continue;
    // 合并时再次 stat；目录未完整读取时，不会误删仍存在的文件。
    if (scannedDirs.has(dirname(file)) || allRoot && dirname(dirname(file)) === allRoot) deletes.add(file);
  }
  return deletes;
}

async function mapConcurrent<T, R>(items: readonly T[], fn: (value: T, index: number) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
  const values = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, CONCURRENCY) }, async () => {
    while (next < items.length) {
      signal?.throwIfAborted();
      const i = next++;
      values[i] = await fn(items[i]!, i);
    }
  }));
  return values;
}

function sortSessions(sessions: SessionInfo[]): SessionInfo[] {
  return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime() || basename(b.path).localeCompare(basename(a.path)));
}

function cwdMatches(value: string, cwd: string): boolean {
  if (!value) return false;
  try {
    const path = value.startsWith("file://") ? fileURLToPath(value)
      : value === "~" ? homedir() : value.startsWith("~/") || value.startsWith(`~${sep}`) ? join(homedir(), value.slice(2)) : value;
    return pathsEqual(path, cwd);
  } catch {
    return false;
  }
}

function pathsEqual(a: string, b: string): boolean {
  const left = resolve(a), right = resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}
