import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDirectory, getSyncDirectory, loadSyncConfig, SYNC_REPO_COMPONENT, type SyncConfig, type SyncRule } from "./config.ts";
import { createGitRepo, type SyncRepo } from "./git.ts";
import { applyRule, hashText, projectRule } from "./rules.ts";
import { loadSyncState, saveSyncState, type SyncState } from "./state.ts";

export interface SyncReport {
  pulled: string[];
  pushed: string[];
  backups: string[];
  errors: string[];
}

export interface SyncDependencies {
  agentDir: string;
  syncDir: string;
  repo: SyncRepo;
  now?: () => Date;
}

const LOCK_STALE_MS = 2 * 60 * 1000;

// runSync 执行一次三方同步：准备仓库、逐规则判断推送或拉取、提交推送成功后更新基线。
export async function runSync(config: SyncConfig, deps: SyncDependencies): Promise<SyncReport> {
  if (!config.repo) throw new Error("未设置远程仓库");
  const report: SyncReport = { pulled: [], pushed: [], backups: [], errors: [] };
  const prepared = await deps.repo.prepare();
  const state = loadSyncState(config.repo, join(deps.syncDir, "state.json"));
  const next = emptyState(config.repo);
  const pushed: string[] = [];
  for (const rule of config.rules) {
    try {
      const decision = syncRule(rule, deps, prepared.empty, state);
      if (decision.action === "push") {
        report.pushed.push(rule.path);
        pushed.push(rule.path);
        next.bases[rule.path] = decision.hash;
      } else if (decision.action === "pull") {
        report.pulled.push(rule.path);
        if (decision.backup) report.backups.push(decision.backup);
        next.bases[rule.path] = decision.hash;
      } else if (decision.action === "same") {
        next.bases[rule.path] = decision.hash;
      } else if (state.bases[rule.path]) {
        next.bases[rule.path] = state.bases[rule.path];
      }
    } catch (error) {
      report.errors.push(`${rule.path}：${errorText(error)}`);
      if (state.bases[rule.path]) next.bases[rule.path] = state.bases[rule.path];
    }
  }
  let published = false;
  if (report.pushed.length > 0) {
    try {
      published = await deps.repo.publish(commitMessage(deps.now?.() ?? new Date()));
      if (!published) report.pushed = [];
    } catch (error) {
      report.pushed = [];
      report.errors.push(`推送失败：${errorText(error)}`);
    }
  }
  for (const [path, hash] of Object.entries(next.bases)) {
    if (pushed.includes(path)) {
      if (published) state.bases[path] = hash;
    } else if (hash) {
      state.bases[path] = hash;
    }
  }
  saveSyncState(state, join(deps.syncDir, "state.json"));
  return report;
}

// runAutoSync 会话开始时自动同步入口：读配置、获取多进程锁、执行同步并通知结果。
export async function runAutoSync(ctx: ExtensionContext, deps?: Partial<SyncDependencies>): Promise<void> {
  const syncDir = deps?.syncDir ?? getSyncDirectory();
  const loaded = loadSyncConfig(join(syncDir, "config.json"));
  if (loaded.error) notify(ctx, `同步配置有问题：${loaded.error}`, "warning");
  if (!loaded.config.repo || !loaded.config.autoSync) return;
  if (!acquireLock(join(syncDir, "repo.lock"))) return;
  try {
    const report = await runSync(loaded.config, {
      agentDir: deps?.agentDir ?? getAgentDirectory(),
      syncDir,
      repo: deps?.repo ?? createGitRepo(loaded.config.repo, join(syncDir, "repo")),
      now: deps?.now,
    });
    notifyReport(ctx, report);
  } catch (error) {
    notify(ctx, `配置同步失败：${errorText(error)}`, "warning");
  } finally {
    releaseLock(join(syncDir, "repo.lock"));
  }
}

type Decision =
  | { action: "skip" }
  | { action: "same"; hash: string }
  | { action: "push"; hash: string }
  | { action: "pull"; hash: string; backup?: string };

function syncRule(rule: SyncRule, deps: SyncDependencies, remoteEmpty: boolean, state: SyncState): Decision {
  const localFile = join(deps.agentDir, rule.path);
  const remoteFile = join(deps.syncDir, "repo", SYNC_REPO_COMPONENT, rule.path);
  const local = projectRule(rule, readOptional(localFile));
  const remote = projectRule(rule, readOptional(remoteFile));
  const base = state.bases[rule.path];
  if (local === undefined && remote === undefined) return { action: "skip" };
  if (remote === undefined || (remoteEmpty && !base)) {
    if (local === undefined) return { action: "skip" };
    writeAtomic(remoteFile, local);
    return { action: "push", hash: hashText(local) };
  }
  if (local === undefined) {
    writeAtomic(localFile, applyRule(rule, undefined, remote));
    return { action: "pull", hash: hashText(remote) };
  }
  const localHash = hashText(local);
  const remoteHash = hashText(remote);
  if (localHash === remoteHash) return { action: "same", hash: localHash };
  if (base && remoteHash === base) {
    writeAtomic(remoteFile, local);
    return { action: "push", hash: localHash };
  }
  if (base && localHash === base) {
    applyRemote(rule, localFile, remote);
    return { action: "pull", hash: remoteHash };
  }
  const backup = backupLocal(rule.path, localFile, deps);
  applyRemote(rule, localFile, remote);
  return { action: "pull", hash: remoteHash, backup };
}

function applyRemote(rule: SyncRule, localFile: string, remote: string): void {
  const current = readOptional(localFile);
  writeAtomic(localFile, applyRule(rule, current, remote));
}

function backupLocal(rulePath: string, localFile: string, deps: SyncDependencies): string | undefined {
  const current = readOptional(localFile);
  if (current === undefined) return undefined;
  const stamp = (deps.now?.() ?? new Date()).toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const backup = join(deps.syncDir, "backups", stamp, rulePath);
  writeAtomic(backup, current);
  return backup;
}

function notifyReport(ctx: ExtensionContext, report: SyncReport): void {
  if (report.pulled.length > 0) {
    const backup = report.backups.length > 0 ? `；冲突前的本地内容已备份到 ${report.backups.join("、")}` : "";
    notify(ctx, `已从远程同步：${report.pulled.join("、")}，执行 /reload 生效${backup}`, "info");
  } else if (report.pushed.length > 0) {
    notify(ctx, `已推送：${report.pushed.join("、")}`, "info");
  }
  if (report.errors.length > 0) notify(ctx, `部分配置未能同步：${report.errors.join("；")}`, "warning");
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error"): void {
  if (ctx.hasUI) ctx.ui.notify(message, type);
}

function acquireLock(lock: string): boolean {
  try {
    mkdirSync(lock);
    return true;
  } catch (error) {
    if (!isExists(error)) throw error;
    try {
      if (Date.now() - statSync(lock).mtimeMs <= LOCK_STALE_MS) return false;
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
      return true;
    } catch {
      return false;
    }
  }
}

function releaseLock(lock: string): void {
  rmSync(lock, { recursive: true, force: true });
}

function readOptional(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

function writeAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, content, "utf8");
  renameSync(temporary, file);
}

function emptyState(repo: string): SyncState {
  return { version: 1, repo, bases: {} };
}

function commitMessage(now: Date): string {
  return `sync: ${hostname()} ${now.toISOString()}`;
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isExists(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
