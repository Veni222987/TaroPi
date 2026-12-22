import type { CompactOptions } from "@earendil-works/pi-coding-agent";
import { advanceNextAt, armRegistryRules, buildRegistryRules, resumeRegistryRules, type RegistryRule } from "./registry.ts";
import { readAutoCompactRules, type AutoCompactRule } from "./types.ts";

const MAX_TIMEOUT = 2_147_483_647;
const IDLE_READY_POLL_MS = 250;

export interface AutoCompactHost {
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  compact(options?: CompactOptions): void;
  ui: { notify(message: string, level?: "info" | "warning" | "error"): void };
  sessionManager: {
    getBranch(): readonly { type?: string; customType?: string; data?: unknown }[];
    getSessionId(): string;
    getCwd(): string;
    getSessionFile(): string | undefined;
  };
}

export interface AutoCompactHooks {
  onRulesSaved?: (rules: AutoCompactRule[], ctx: AutoCompactHost) => void;
  onActivity?: (ctx: AutoCompactHost, settledAt: number) => Promise<void>;
  onCompacted?: (ctx: AutoCompactHost) => Promise<void>;
  onIdleConsumed?: (ctx: AutoCompactHost) => void;
}

// AutoCompactRuntime 按会话策略调度 every / idle / cron，忙时只记下待补压缩。
export class AutoCompactRuntime {
  rules: AutoCompactRule[] = [];
  private ctx?: AutoCompactHost;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private generation = 0;
  private prompts = 0;
  private streaming = false;
  private pending = false;
  private inflight = false;
  private idleRules: RegistryRule[] = [];
  private idleReadyCheck?: ReturnType<typeof setTimeout>;
  private idleRevision = 0;
  private lifecycle = 0;
  private restored = false;
  private ready = false;

  constructor(
    private readonly persist: (rules: AutoCompactRule[]) => void,
    private readonly hooks: AutoCompactHooks = {},
    private readonly now: () => number = Date.now,
  ) {}

  // restore 恢复分支规则，返回仅对本次启动有效的倒计时恢复回调。
  restore(ctx: AutoCompactHost, defer = false): (persisted: readonly RegistryRule[]) => void {
    this.stop();
    this.ctx = ctx;
    this.restored = true;
    this.ready = !defer;
    this.rules = readAutoCompactRules(ctx.sessionManager.getBranch());
    this.prompts = 0;
    this.streaming = false;
    const lifecycle = this.lifecycle;
    const revision = this.idleRevision;
    this.reschedule();
    return (persisted) => {
      if (this.lifecycle !== lifecycle) return;
      if (this.idleRevision === revision) {
        this.idleRules = resumeRegistryRules(persisted, this.rules.filter((rule) => rule.type === "idle"), this.now());
      }
      this.ready = true;
      this.reschedule();
    };
  }

  // ensureRestored 供命令在 session_start 之前打开面板时读取当前分支。
  ensureRestored(ctx: AutoCompactHost): void {
    if (!this.restored) this.restore(ctx);
  }

  // save 保存策略；参数没变的闲置规则沿用原到期时间。
  save(rules: readonly AutoCompactRule[], ctx?: AutoCompactHost): void {
    if (!this.restored && ctx) this.ensureRestored(ctx);
    if (ctx) this.ctx = ctx;
    this.rules = rules.map((rule) => ({ ...rule }));
    this.idleRules = resumeRegistryRules(this.idleRules, this.rules.filter((rule) => rule.type === "idle"), this.now());
    this.persist(this.rules);
    this.reschedule();
    if (this.ctx) this.hooks.onRulesSaved?.(this.snapshot(), this.ctx);
  }

  // snapshot 复制当前规则，调用方不能修改运行中的调度状态。
  snapshot(): AutoCompactRule[] {
    return this.rules.map((rule) => ({ ...rule }));
  }

  // stop 清掉全部计时器，用于会话切换或退出。
  stop(): void {
    this.generation += 1;
    this.lifecycle += 1;
    this.restored = false;
    this.ready = false;
    this.ctx = undefined;
    this.clearReadyCheck();
    this.clearTimers();
    this.idleRules = [];
    this.pending = false;
    this.inflight = false;
  }

  // onBusy 只在实际运行开始后撤销上一轮的闲置倒计时。
  onBusy(ctx: AutoCompactHost): void {
    this.ctx = ctx;
    this.streaming = true;
    this.disarmIdle();
  }

  // onSettled 整轮运行结束后用同一个时间戳调度和持久化。
  onSettled(ctx: AutoCompactHost): Promise<void> | undefined {
    this.ctx = ctx;
    let saved: Promise<void> | undefined;
    if (this.streaming) {
      this.streaming = false;
      const settledAt = this.now();
      this.idleRules = armRegistryRules(buildRegistryRules(this.rules.filter((rule) => rule.type === "idle"), settledAt), settledAt);
      saved = this.hooks.onActivity?.(ctx, settledAt);
      this.scheduleIdle();
    }
    this.flush();
    return saved;
  }

  // onPrompt 不让自动压缩打断正在等待用户的扩展弹窗。
  onPrompt(active: boolean, ctx?: AutoCompactHost): void {
    if (ctx) this.ctx = ctx;
    this.prompts = Math.max(0, this.prompts + (active ? 1 : -1));
    if (!active) this.flush();
  }

  // onCompactFinished 释放本次请求，待 Pi 回到空闲后再处理挂起的调度。
  onCompactFinished(ctx?: AutoCompactHost): void {
    if (ctx) this.ctx = ctx;
    this.inflight = false;
    this.flush();
  }

  // onCompactFailed 空会话无需再次尝试；真实错误或取消保留注册表到期时间。
  onCompactFailed(ctx: AutoCompactHost, error?: string): void {
    this.ctx = ctx;
    if (!this.inflight && error && isEmptyCompaction(error)) this.consumeIdle();
    if (!this.inflight) this.flush();
  }

  // onCompacted 压缩成功后清掉闲置倒计时；一次压缩满足本轮所有到期规则。
  onCompacted(ctx: AutoCompactHost): Promise<void> | undefined {
    this.ctx = ctx;
    this.pending = false;
    this.disarmIdle();
    return this.hooks.onCompacted?.(ctx);
  }

  private reschedule(): void {
    this.generation += 1;
    this.clearTimers();
    if (!this.ready) return;
    for (const rule of this.rules) {
      if (!rule.enabled || rule.type === "idle") continue;
      this.schedulePeriodic(rule);
    }
    this.scheduleIdle();
  }

  private schedulePeriodic(rule: AutoCompactRule): void {
    const nextAt = advanceNextAt(rule, this.now());
    if (nextAt === null) return;
    this.schedule(rule.id, nextAt, () => {
      this.schedulePeriodic(rule);
      this.pending = true;
      this.flush();
    });
  }

  private scheduleIdle(): void {
    if (!this.ready) return;
    for (const rule of this.idleRules) {
      if (rule.nextAt !== null && !this.timers.has(rule.id)) this.schedule(rule.id, rule.nextAt, () => this.flush());
    }
  }

  private schedule(id: string, nextAt: number, onDue: () => void): void {
    const generation = this.generation;
    const wait = Math.min(MAX_TIMEOUT, Math.max(1, nextAt - this.now()));
    const timer = setTimeout(() => {
      if (generation !== this.generation) return;
      this.timers.delete(id);
      if (nextAt > this.now()) this.schedule(id, nextAt, onDue);
      else onDue();
    }, wait);
    this.timers.set(id, timer);
  }

  private flush(): void {
    const ctx = this.ctx;
    if (!ctx || !this.ready || this.inflight) return;
    const now = this.now();
    const idleDue = this.idleRules.some((rule) => rule.nextAt !== null && rule.nextAt <= now);
    if (!idleDue && !this.pending) return;
    if (this.isBlocked()) {
      // 部分 Pi 操作结束时没有扩展事件；仅在已有过期任务时检查就绪状态。
      if (idleDue && !this.prompts && !this.streaming && !this.idleReadyCheck) {
        this.idleReadyCheck = setTimeout(() => {
          this.idleReadyCheck = undefined;
          this.flush();
        }, IDLE_READY_POLL_MS);
      }
      return;
    }
    if (idleDue) this.disarmIdle();
    this.pending = false;
    this.inflight = true;
    const lifecycle = this.lifecycle;
    const onError = (error: unknown) => {
      if (this.lifecycle !== lifecycle) return;
      if (isEmptyCompaction(error)) this.consumeIdle();
      if (!isSkippableCompactError(error)) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`自动压缩失败：${message}`, "warning");
      }
      this.onCompactFinished();
    };
    try {
      ctx.compact({
        onComplete: () => { if (this.lifecycle === lifecycle) this.onCompactFinished(); },
        onError,
      });
    } catch (error) {
      onError(error);
    }
  }

  private consumeIdle(): void {
    this.disarmIdle();
    if (this.ctx) this.hooks.onIdleConsumed?.(this.ctx);
  }

  private disarmIdle(): void {
    this.idleRevision += 1;
    this.idleRules = [];
    this.clearReadyCheck();
    this.clearIdleTimers();
  }

  private clearReadyCheck(): void {
    if (this.idleReadyCheck) clearTimeout(this.idleReadyCheck);
    this.idleReadyCheck = undefined;
  }

  private isBlocked(): boolean {
    const ctx = this.ctx;
    if (!ctx) return true;
    try {
      return this.prompts > 0 || this.streaming || !ctx.isIdle() || ctx.hasPendingMessages();
    } catch {
      // 会话被替换或重载后旧 ctx 会失效，此时按阻塞处理，等下个事件重新拿上下文。
      return true;
    }
  }

  private clearIdleTimers(): void {
    for (const rule of this.rules) {
      if (rule.type !== "idle") continue;
      const timer = this.timers.get(rule.id);
      if (!timer) continue;
      clearTimeout(timer);
      this.timers.delete(rule.id);
    }
  }

  private clearTimers(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

// isSkippableCompactError 识别没有新内容或用户取消，避免定时器反复报错。
export function isSkippableCompactError(error: unknown): boolean {
  return isEmptyCompaction(error) || /\bcancell?ed\b/i.test(error instanceof Error ? error.message : String(error));
}

function isEmptyCompaction(error: unknown): boolean {
  return /Already compacted|Nothing to compact/i.test(error instanceof Error ? error.message : String(error));
}
