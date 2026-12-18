// 网络工具紧凑渲染：对齐 pi-compact-tools 的调用行、状态点与折叠结果摘要。
import type { AgentToolResult, Theme, ThemeColor, ToolDefinition, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Container, type Component, sliceByColumn, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

type CompactCallContext<TArgs> = Omit<Parameters<NonNullable<ToolDefinition<any, any, CompactRenderState>["renderCall"]>>[2], "args" | "state"> & {
  args: TArgs;
  state: CompactRenderState;
};

const INDICATOR_INTERVAL_MS = 45;
const RUNNING_FRAME_COUNT = 14;
const RUNNING_MIN_STRENGTH = 0.08;
const GLYPH = "⦁";

type RowStatus = "pending" | "running" | "success" | "error";
type Rgb = { r: number; g: number; b: number };

const ANSI_BASIC_RGB: readonly Rgb[] = [
  { r: 0, g: 0, b: 0 }, { r: 128, g: 0, b: 0 }, { r: 0, g: 128, b: 0 }, { r: 128, g: 128, b: 0 },
  { r: 0, g: 0, b: 128 }, { r: 128, g: 0, b: 128 }, { r: 0, g: 128, b: 128 }, { r: 192, g: 192, b: 192 },
  { r: 128, g: 128, b: 128 }, { r: 255, g: 0, b: 0 }, { r: 0, g: 255, b: 0 }, { r: 255, g: 255, b: 0 },
  { r: 0, g: 0, b: 255 }, { r: 255, g: 0, b: 255 }, { r: 0, g: 255, b: 255 }, { r: 255, g: 255, b: 255 },
];

export interface CompactRenderState {
  startedAt?: number;
  endedAt?: number;
  settled?: boolean;
  failed?: boolean;
  lastContent?: unknown;
  lastDetails?: unknown;
  lastPartial?: boolean;
  lastExpanded?: boolean;
  lastFailed?: boolean;
  lastStatusText?: string;
}

export interface CompactSummary {
  failed: boolean;
  text: string;
}

export interface CompactSummaryInput<TArgs> {
  args: TArgs;
  details: Record<string, unknown> | undefined;
  isError: boolean;
  isPartial: boolean;
}

export interface CompactToolRenderSpec<TArgs> {
  formatCall: (args: TArgs) => string;
  summarize: (input: CompactSummaryInput<TArgs>) => CompactSummary;
}

interface RenderContext<TArgs> {
  state: CompactRenderState;
  ctx: CompactCallContext<TArgs>;
}

const indicatorInvalidators = new Map<string, () => void>();
let indicatorTimer: ReturnType<typeof setInterval> | undefined;
let indicatorFrame = 0;

function ansi256ToRgb(index: number): Rgb {
  if (index < 16) return ANSI_BASIC_RGB[index] ?? { r: 192, g: 192, b: 192 };
  if (index < 232) {
    const value = index - 16;
    const channel = (part: number) => part === 0 ? 0 : 55 + part * 40;
    return { r: channel(Math.floor(value / 36)), g: channel(Math.floor((value % 36) / 6)), b: channel(value % 6) };
  }
  const gray = 8 + Math.min(23, index - 232) * 10;
  return { r: gray, g: gray, b: gray };
}

function rgbToAnsi256(rgb: Rgb): number {
  let bestIndex = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < 256; index++) {
    const candidate = ansi256ToRgb(index);
    const distance = (rgb.r - candidate.r) ** 2 + (rgb.g - candidate.g) ** 2 + (rgb.b - candidate.b) ** 2;
    if (distance >= bestDistance) continue;
    bestIndex = index;
    bestDistance = distance;
  }
  return bestIndex;
}

function themeColorRgb(theme: Theme, color: ThemeColor): Rgb | undefined {
  if (typeof theme.getFgAnsi !== "function") return undefined;
  const ansi = theme.getFgAnsi(color);
  const trueColor = ansi.match(/\[38;2;(\d+);(\d+);(\d+)m/u);
  if (trueColor) return { r: Number(trueColor[1]), g: Number(trueColor[2]), b: Number(trueColor[3]) };
  const indexed = ansi.match(/\[38;5;(\d+)m/u);
  return indexed ? ansi256ToRgb(Number(indexed[1])) : undefined;
}

function interpolateRgb(from: Rgb, to: Rgb, amount: number): Rgb {
  const bounded = Math.max(0, Math.min(1, amount));
  const channel = (start: number, end: number) => Math.round(start + (end - start) * bounded);
  return { r: channel(from.r, to.r), g: channel(from.g, to.g), b: channel(from.b, to.b) };
}

function colorizeRgb(theme: Theme, color: Rgb, text: string): string {
  if (typeof theme.getColorMode === "function" && theme.getColorMode() === "256color") {
    return `\x1b[38;5;${rgbToAnsi256(color)}m${text}\x1b[39m`;
  }
  return `\x1b[38;2;${color.r};${color.g};${color.b}m${text}\x1b[39m`;
}

function indicatorStrength(frame: number): number {
  const normalized = ((frame % RUNNING_FRAME_COUNT) + RUNNING_FRAME_COUNT) % RUNNING_FRAME_COUNT;
  const wave = (Math.cos((normalized / RUNNING_FRAME_COUNT) * Math.PI * 2) + 1) / 2;
  return RUNNING_MIN_STRENGTH + (1 - RUNNING_MIN_STRENGTH) * wave;
}

function paintIndicator(theme: Theme, status: RowStatus, frame: number): string {
  if (status === "running") {
    const bright = themeColorRgb(theme, "borderAccent");
    const dim = themeColorRgb(theme, "borderMuted");
    if (bright && dim) return colorizeRgb(theme, interpolateRgb(dim, bright, indicatorStrength(frame)), GLYPH);
    const strength = indicatorStrength(frame);
    const tone: ThemeColor = strength >= 0.7 ? "borderAccent" : strength >= 0.35 ? "border" : "borderMuted";
    return theme.fg(tone, GLYPH);
  }
  const tone: ThemeColor = status === "success" ? "success" : status === "error" ? "error" : "borderAccent";
  return theme.fg(tone, GLYPH);
}

function rowStatus<TArgs>(state: CompactRenderState, ctx: CompactCallContext<TArgs>): RowStatus {
  if (state.failed || ctx.isError) return "error";
  if (state.settled) return "success";
  if (ctx.executionStarted || !ctx.argsComplete || ctx.isPartial) return "running";
  return "pending";
}

function syncIndicator(toolCallId: string, running: boolean, invalidate: () => void): number {
  if (!running) {
    indicatorInvalidators.delete(toolCallId);
    if (indicatorInvalidators.size === 0 && indicatorTimer) {
      clearInterval(indicatorTimer);
      indicatorTimer = undefined;
      indicatorFrame = 0;
    }
    return 0;
  }
  indicatorInvalidators.set(toolCallId, invalidate);
  if (!indicatorTimer) {
    indicatorTimer = setInterval(() => {
      indicatorFrame++;
      for (const request of indicatorInvalidators.values()) request();
    }, INDICATOR_INTERVAL_MS);
    indicatorTimer.unref?.();
  }
  return indicatorFrame;
}

/** stopCompactIndicatorTimers 停掉全部运行中指示点动画，供测试收尾 */
export function stopCompactIndicatorTimers(): void {
  if (indicatorTimer) clearInterval(indicatorTimer);
  indicatorTimer = undefined;
  indicatorInvalidators.clear();
  indicatorFrame = 0;
}

function collapse(text: string): string {
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\s+/g, " ").trim();
}

/** quoteCompact 把单行参数包进双引号，并去掉控制字符 */
export function quoteCompact(text: string): string {
  return `"${collapse(text).replace(/"/g, '\\"')}"`;
}

/** positiveInt 仅接受有限正整数，其余参数不展示 */
export function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** detailNumber 读取 details 里的有限数字，缺失时为 0 */
export function detailNumber(details: Record<string, unknown> | undefined, key: string): number {
  const value = details?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** detailText 读取 details 里的非空字符串 */
export function detailText(details: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = details?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** formatCompactChars 把字符数格式化为 N chars、X.Xk chars 或 X.XM chars */
export function formatCompactChars(count: number): string {
  const value = Number.isFinite(count) ? Math.max(0, count) : 0;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M chars`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k chars`;
  return `${Math.round(value)} chars`;
}

/** truncateSingleLine 压平空白并截断过长的单行文本 */
export function truncateSingleLine(text: string, maxChars: number): string {
  const flat = collapse(text);
  if (maxChars <= 0) return "";
  const chars = [...flat];
  if (chars.length <= maxChars) return flat;
  if (maxChars === 1) return "…";
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function formatDurationMs(elapsedMs: number): string {
  return `${(Math.max(0, elapsedMs) / 1000).toFixed(3)}s`;
}

function formatElapsed<TArgs>(ctx: CompactCallContext<TArgs>, state: CompactRenderState): string | undefined {
  if (typeof ctx.durationMs === "number" && Number.isFinite(ctx.durationMs)) return formatDurationMs(ctx.durationMs);
  if (state.startedAt !== undefined && state.endedAt !== undefined) return formatDurationMs(state.endedAt - state.startedAt);
  return undefined;
}

function ensureState<TArgs>(ctx: CompactCallContext<TArgs>): CompactRenderState {
  if (!ctx.state || typeof ctx.state !== "object") ctx.state = {};
  return ctx.state;
}

function asDetails(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function textFrom(result: AgentToolResult<unknown>): string {
  if (!Array.isArray(result.content)) return "";
  return result.content.flatMap((item) => item.type === "text" && typeof item.text === "string" ? [item.text] : []).join("\n");
}

function hardWrapTextWithAnsi(text: string, width: number): string[] {
  const safeWidth = Math.max(1, width);
  const wrapped: string[] = [];
  for (const logicalLine of text.replace(/\t/g, "   ").split("\n")) {
    const lineWidth = visibleWidth(logicalLine);
    if (lineWidth === 0) {
      wrapped.push("");
      continue;
    }
    let offset = 0;
    while (offset < lineWidth) {
      if (offset > 0) {
        const remainder = sliceByColumn(logicalLine, offset, lineWidth - offset, true);
        const whitespace = stripTerminalSequences(remainder).match(/^\s+/u)?.[0] ?? "";
        offset += visibleWidth(whitespace);
        if (offset >= lineWidth) break;
      }
      wrapped.push(sliceByColumn(logicalLine, offset, safeWidth, true));
      offset += safeWidth;
    }
  }
  return wrapped;
}

class SnapshotComponent implements Component {
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(private readonly renderLines: (width: number) => string[]) {}

  render(width: number): string[] {
    if (this.cachedWidth !== width || !this.cachedLines) {
      this.cachedWidth = width;
      this.cachedLines = this.renderLines(width);
    }
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}

class CachedContainer extends Container {
  private cachedWidth?: number;
  private cachedLines?: readonly string[];

  override render(width: number): readonly string[] {
    if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;
    this.cachedWidth = width;
    this.cachedLines = super.render(width);
    return this.cachedLines;
  }

  override invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    super.invalidate();
  }
}

class CallLine<TArgs> implements Component {
  constructor(
    private readonly name: string,
    private readonly details: string,
    private readonly theme: Theme,
    private readonly context: RenderContext<TArgs>,
  ) {}

  render(width: number): string[] {
    const { state, ctx } = this.context;
    const status = rowStatus(state, ctx);
    const frame = syncIndicator(ctx.toolCallId, status === "running", () => ctx.invalidate());
    const title = `${paintIndicator(this.theme, status, frame)} ${this.theme.fg("toolTitle", this.theme.bold(this.name))}`;
    const text = this.details ? `${title} ${this.theme.fg("toolOutput", this.details)}` : title;
    const continuation = this.theme.fg("border", " │ ");
    const contentWidth = Math.max(1, width - visibleWidth(continuation));
    return hardWrapTextWithAnsi(text, contentWidth).map((line, index) => `${index === 0 ? " " : continuation}${line}`);
  }

  invalidate(): void {}
}

function renderFooter(text: string, theme: Theme): Component {
  const styled = theme.fg("borderAccent", text);
  const first = theme.fg("border", " └─ ");
  const continuation = "    ";
  const prefixWidth = Math.max(visibleWidth(first), visibleWidth(continuation));
  return new SnapshotComponent((width) => {
    const lines = wrapTextWithAnsi(styled, Math.max(1, width - prefixWidth));
    return lines.map((line, index) => `${index === 0 ? first : continuation}${line}`);
  });
}

function renderBody(text: string, theme: Theme, isError: boolean): Component | undefined {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\t/g, "   ").trimEnd();
  if (!normalized) return undefined;
  const color: ThemeColor = isError ? "error" : "toolOutput";
  const styled = normalized.split("\n").map((line) => theme.fg(color, line)).join("\n");
  const prefix = theme.fg("border", " │ ");
  const prefixWidth = visibleWidth(prefix);
  return new SnapshotComponent((width) => wrapTextWithAnsi(styled, Math.max(1, width - prefixWidth)).map((line) => `${prefix}${line}`));
}

/** createCompactToolRenderers 为网络工具生成紧凑调用行与折叠结果行 */
export function createCompactToolRenderers<TArgs>(name: string, spec: CompactToolRenderSpec<TArgs>): {
  renderShell: "self";
  renderCall: (args: TArgs, theme: Theme, ctx: CompactCallContext<TArgs>) => Component;
  renderResult: (
    result: AgentToolResult<unknown>,
    options: ToolRenderResultOptions,
    theme: Theme,
    ctx: CompactCallContext<TArgs>,
  ) => Component;
} {
  return {
    renderShell: "self",
    renderCall(args, theme, ctx) {
      const state = ensureState(ctx);
      if (!state.settled && (ctx.isPartial || !ctx.argsComplete) && state.startedAt === undefined) state.startedAt = Date.now();
      const details = collapse(spec.formatCall(args)) || "…";
      return new CallLine(name, details, theme, { state, ctx });
    },
    renderResult(result, options, theme, ctx) {
      const state = ensureState(ctx);
      const details = asDetails(result.details);
      const summary = spec.summarize({ args: ctx.args, details, isError: ctx.isError, isPartial: options.isPartial });
      const summaryText = typeof summary.text === "string" ? summary.text : "";
      if (options.isPartial) {
        if (state.startedAt === undefined) state.startedAt = Date.now();
      } else {
        state.settled = true;
        state.failed = summary.failed || ctx.isError;
        if (state.startedAt !== undefined && state.endedAt === undefined) state.endedAt = Date.now();
        syncIndicator(ctx.toolCallId, false, () => ctx.invalidate());
      }
      const failed = state.failed === true || ctx.isError;
      const duration = options.isPartial ? undefined : formatElapsed(ctx, state);
      const statusText = options.isPartial
        ? (summaryText || "Running")
        : `${failed ? "Failed" : "Done"}${duration ? ` in ${duration}` : ""}${summaryText ? ` (${summaryText})` : ""}`;
      if (
        ctx.lastComponent
        && state.lastContent === result.content
        && state.lastDetails === result.details
        && state.lastPartial === options.isPartial
        && state.lastExpanded === options.expanded
        && state.lastFailed === failed
        && state.lastStatusText === statusText
      ) return ctx.lastComponent;

      state.lastContent = result.content;
      state.lastDetails = result.details;
      state.lastPartial = options.isPartial;
      state.lastExpanded = options.expanded;
      state.lastFailed = failed;
      state.lastStatusText = statusText;

      const container = new CachedContainer();
      if (options.expanded) {
        const body = renderBody(textFrom(result), theme, failed);
        if (body) container.addChild(body);
      }
      container.addChild(renderFooter(statusText, theme));
      return container;
    },
  };
}
