// 把会话策略同步到离线注册表，并维护心跳与 cron 任务。
import { ensureScannerCron, hasScannerCron, removeScannerCron, type CrontabResult } from "./crontab.ts";
import { SessionLiveness } from "./liveness.ts";
import { isOfflineCompacting } from "./ownership.ts";
import {
  advanceRegistryRules,
  armRegistryRules,
  disarmIdleRules,
  hasEnabledRules,
  listRegistryEntries,
  readRegistryEntry,
  removeRegistryEntry,
  resumeRegistryRules,
  writeRegistryEntry,
  type RegistryEntry,
  type RegistryRule,
} from "./registry.ts";
import type { AutoCompactRule } from "./types.ts";

export interface OfflineSyncHost {
  sessionManager: {
    getSessionId(): string;
    getCwd(): string;
    getSessionFile(): string | undefined;
    getSessionName?(): string | undefined;
  };
}

export interface OfflineSyncDeps {
  liveness?: SessionLiveness;
  ensureCron?: () => Promise<CrontabResult>;
  cronInstalled?: () => Promise<boolean>;
  removeCron?: () => Promise<CrontabResult>;
  warn?: (message: string) => void;
  now?: () => number;
}

export interface OfflineStatus {
  cronInstalled: boolean;
  entries: RegistryEntry[];
}

// OfflineCompactSync 负责注册表、心跳与 cron 的写入，写入串行执行避免互相覆盖。
export class OfflineCompactSync {
  private readonly liveness: SessionLiveness;
  private readonly ensureCron: () => Promise<CrontabResult>;
  private readonly cronInstalled: () => Promise<boolean>;
  private readonly removeCron: () => Promise<CrontabResult>;
  private readonly warn: (message: string) => void;
  private readonly now: () => number;
  private queue: Promise<void> = Promise.resolve();

  constructor(deps: OfflineSyncDeps = {}) {
    this.liveness = deps.liveness ?? new SessionLiveness();
    this.ensureCron = deps.ensureCron ?? (() => ensureScannerCron());
    this.cronInstalled = deps.cronInstalled ?? (() => hasScannerCron());
    this.removeCron = deps.removeCron ?? (() => removeScannerCron());
    this.warn = deps.warn ?? (() => undefined);
    this.now = deps.now ?? Date.now;
  }

  // start 先发布在线心跳，再检查离线压缩归属；undefined 表示离线方已经接手。
  async start(rules: readonly AutoCompactRule[], ctx: OfflineSyncHost): Promise<RegistryRule[] | undefined> {
    const target = readTarget(ctx);
    if (!target) return [];
    const ownership = this.liveness.start(target.sessionId).then(async () => !await isOfflineCompacting(target.sessionId)).catch((error: unknown) => {
      this.warn(`无法确认自动压缩归属：${error instanceof Error ? error.message : String(error)}`);
      return false;
    });
    const restored = this.syncRules(rules, target, ownership);
    return await ownership ? restored : undefined;
  }

  // save 在策略保存后同步注册表；全部停用时删除条目。
  async save(rules: readonly AutoCompactRule[], ctx: OfflineSyncHost): Promise<void> {
    await this.syncRules(rules, readTarget(ctx));
  }

  // recordBusy 在新一轮对话开始时清掉上一轮的闲置倒计时。
  recordBusy(ctx: OfflineSyncHost): Promise<void> {
    return this.update(ctx, (entry) => entry.failure || entry.rules.some((rule) => rule.type === "idle" && rule.nextAt !== null)
      ? { ...entry, updatedAt: this.now(), rules: disarmIdleRules(entry.rules) }
      : undefined);
  }

  // recordActivity 在整轮对话结束后按同一时间戳重设闲置倒计时。
  recordActivity(ctx: OfflineSyncHost, settledAt = this.now()): Promise<void> {
    return this.update(ctx, (entry, target) => ({
      ...entry,
      ...target,
      updatedAt: settledAt,
      lastActiveAt: settledAt,
      rules: armRegistryRules(entry.rules, settledAt),
    }));
  }

  // recordCompacted 在压缩完成后推进周期规则并清掉闲置倒计时。
  recordCompacted(ctx: OfflineSyncHost): Promise<void> {
    return this.update(ctx, (entry) => {
      const now = this.now();
      return { ...entry, updatedAt: now, rules: advanceRegistryRules(entry.rules, now) };
    });
  }

  // stop 在状态落盘后停止心跳；重载时保留最后一次心跳，交给同进程的新实例刷新。
  async stop(keepHeartbeat = false): Promise<void> {
    await this.queue;
    await this.liveness.stop(keepHeartbeat);
  }

  // status 返回 cron 安装状态与注册表中的会话列表。
  async status(): Promise<OfflineStatus> {
    await this.queue.catch(() => undefined);
    return { cronInstalled: await this.cronInstalled().catch(() => false), entries: await listRegistryEntries() };
  }

  // removeCronTask 手动移除扫描任务。
  async removeCronTask(): Promise<CrontabResult> {
    const result = await this.removeCron().catch((error: unknown) => ({
      status: "failed" as const,
      message: error instanceof Error ? error.message : String(error),
    }));
    if (result.status === "failed") this.warn(`移除离线压缩 cron 任务失败：${result.message ?? "未知错误"}`);
    return result;
  }

  private syncRules(rules: readonly AutoCompactRule[], target: SessionTarget | undefined, ownership?: Promise<boolean>): Promise<RegistryRule[]> {
    const synced = this.enqueue(async () => {
      if (!target || (ownership && !await ownership)) return [];
      if (!hasEnabledRules(rules)) {
        await removeRegistryEntry(target.sessionId);
        return [];
      }
      const previous = await readRegistryEntry(target.sessionId);
      const now = this.now();
      const entry: RegistryEntry = {
        version: 1,
        ...target,
        updatedAt: now,
        lastActiveAt: previous?.lastActiveAt,
        rules: resumeRegistryRules(previous?.rules, rules, now),
      };
      await writeRegistryEntry(entry);
      return entry.rules;
    }, []);
    return synced.then((rules) => {
      if (rules.length > 0) void this.ensureCronSafely();
      return rules;
    });
  }

  private update(ctx: OfflineSyncHost, change: (entry: RegistryEntry, target: SessionTarget) => RegistryEntry | undefined): Promise<void> {
    const target = readTarget(ctx);
    return this.enqueue(async () => {
      if (!target) return;
      const entry = await readRegistryEntry(target.sessionId);
      if (!entry || !hasEnabledRules(entry.rules)) return;
      const next = change(entry, target);
      if (next) await writeRegistryEntry({ ...next, failure: undefined });
    }, undefined);
  }

  private enqueue<T>(task: () => Promise<T>, fallback: T): Promise<T> {
    const next = this.queue.then(task).catch((error: unknown) => {
      this.warn(`离线压缩状态写入失败：${error instanceof Error ? error.message : String(error)}`);
      return fallback;
    });
    this.queue = next.then(() => undefined);
    return next;
  }

  private async ensureCronSafely(): Promise<void> {
    const result = await this.ensureCron().catch((error: unknown) => ({
      status: "failed" as const,
      message: error instanceof Error ? error.message : String(error),
    }));
    if (result.status === "failed") this.warn(`安装离线压缩 cron 任务失败：${result.message ?? "未知错误"}`);
  }
}

type SessionTarget = Pick<RegistryEntry, "sessionId" | "cwd" | "name" | "sessionFile">;

function readTarget(ctx: OfflineSyncHost): SessionTarget | undefined {
  const sessionId = ctx.sessionManager.getSessionId();
  const cwd = ctx.sessionManager.getCwd();
  if (!sessionId || !cwd) return undefined;
  const target: { sessionId: string; cwd: string; name?: string; sessionFile?: string } = { sessionId, cwd };
  const name = ctx.sessionManager.getSessionName?.();
  if (name) target.name = name;
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (sessionFile) target.sessionFile = sessionFile;
  return target;
}
