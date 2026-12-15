import { matchesKey, Key, sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { describeCron, parseCron } from "./cron.ts";
import { createRuleId, formatRule, isTimeUnit, type AutoCompactRule, type AutoCompactType, type TimeUnit } from "./types.ts";

const TYPES: AutoCompactType[] = ["every", "idle", "cron"];
const UNITS: TimeUnit[] = ["s", "m", "h"];
const PANEL_WIDTH = 72;
const DEFAULT_BLINK_INTERVAL_MS = 530;
const FIELD_PREFIX_WIDTH = 8;
const SWITCH_TOKEN_WIDTH = 9;

export interface AutoCompactPanelOptions {
  tui?: Pick<TUI, "requestRender">;
  theme?: Pick<Theme, "fg" | "bold">;
  blinkIntervalMs?: number;
}

interface Draft {
  id: string;
  enabled: boolean;
  type: AutoCompactType;
  value: string;
  unit: TimeUnit;
  cron: string;
  isNew: boolean;
}

// AutoCompactPanel 编辑当前会话的多条自动压缩策略；保存返回新列表，取消返回 null。
export class AutoCompactPanel implements Component {
  private rules: AutoCompactRule[];
  private selected = 0;
  private mode: "list" | "edit" = "list";
  private draft?: Draft;
  private field = 0;
  private cachedWidth?: number;
  private cachedLines?: string[];
  private readonly tui?: Pick<TUI, "requestRender">;
  private readonly theme?: Pick<Theme, "fg" | "bold">;
  private readonly blinkIntervalMs: number;
  private blinkTimer?: ReturnType<typeof setInterval>;
  private cursorVisible = true;

  constructor(
    rules: readonly AutoCompactRule[],
    private readonly onDone: (rules: AutoCompactRule[] | null) => void,
    options?: AutoCompactPanelOptions,
  ) {
    this.rules = rules.map((rule) => ({ ...rule }));
    this.tui = options?.tui;
    this.theme = options?.theme;
    this.blinkIntervalMs = options?.blinkIntervalMs ?? DEFAULT_BLINK_INTERVAL_MS;
  }

  dispose(): void {
    this.stopBlink();
  }

  handleInput(data: string): void {
    if (this.mode === "edit") this.handleEdit(data);
    else this.handleList(data);
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    const lines = this.mode === "edit" && this.draft ? this.renderEdit(width) : this.renderList(width);
    this.cachedLines = lines;
    this.cachedWidth = width;
    return lines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  private handleList(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.stopBlink();
      this.onDone(null);
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.selected = Math.max(0, this.selected - 1);
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.selected = Math.min(Math.max(0, this.rules.length - 1), this.selected + 1);
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.space) && this.rules[this.selected]) {
      this.rules[this.selected] = { ...this.rules[this.selected]!, enabled: !this.rules[this.selected]!.enabled };
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.enter) || data === "e") {
      const rule = this.rules[this.selected];
      if (rule) this.beginEdit(rule, false);
      return;
    }
    if (data === "a" || data === "n") {
      this.beginEdit({
        id: createRuleId(),
        enabled: true,
        type: "every",
        value: 30,
        unit: "m",
      }, true);
      return;
    }
    if ((data === "d" || matchesKey(data, Key.backspace) || matchesKey(data, Key.delete)) && this.rules.length > 0) {
      this.rules.splice(this.selected, 1);
      this.selected = Math.max(0, Math.min(this.selected, this.rules.length - 1));
      this.invalidate();
      return;
    }
    if (data === "s") {
      this.stopBlink();
      this.onDone(this.rules.map((rule) => ({ ...rule })));
    }
  }

  private beginEdit(rule: AutoCompactRule, isNew: boolean): void {
    this.draft = {
      id: rule.id,
      enabled: rule.enabled,
      type: rule.type,
      value: rule.value === undefined ? "30" : String(rule.value),
      unit: rule.unit ?? "m",
      cron: rule.cron ?? "",
      isNew,
    };
    this.field = 0;
    this.mode = "edit";
    this.refreshEdit();
  }

  private handleEdit(data: string): void {
    const draft = this.draft;
    if (!draft) return;
    const fields = fieldNames(draft.type);
    if (matchesKey(data, Key.escape)) {
      this.stopBlink();
      this.mode = "list";
      this.draft = undefined;
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.field = Math.max(0, this.field - 1);
      this.refreshEdit();
      return;
    }
    if (matchesKey(data, Key.down) || (matchesKey(data, Key.tab) && fields[this.field] !== "type" && fields[this.field] !== "unit")) {
      this.field = Math.min(fields.length - 1, this.field + 1);
      this.refreshEdit();
      return;
    }
    const field = fields[this.field] ?? "type";
    if ((matchesKey(data, Key.left) || matchesKey(data, Key.right)) && (field === "type" || field === "unit")) {
      const direction = matchesKey(data, Key.left) ? -1 : 1;
      if (field === "type") draft.type = cycle(TYPES, draft.type, direction);
      else draft.unit = cycle(UNITS, draft.unit, direction);
      this.field = Math.min(this.field, fieldNames(draft.type).length - 1);
      this.refreshEdit();
      return;
    }
    if (matchesKey(data, Key.enter)) {
      const rule = draftToRule(draft);
      if (!rule) return;
      if (draft.isNew) this.rules.push(rule);
      else {
        const index = this.rules.findIndex((item) => item.id === rule.id);
        if (index >= 0) this.rules[index] = rule;
        else this.rules.push(rule);
        this.selected = Math.max(0, index);
      }
      if (draft.isNew) this.selected = this.rules.length - 1;
      this.stopBlink();
      this.mode = "list";
      this.draft = undefined;
      this.invalidate();
      return;
    }
    if (field === "value") {
      if (matchesKey(data, Key.backspace)) draft.value = draft.value.slice(0, -1);
      else if (/^\d$/.test(data) && draft.value.length < 6) draft.value += data;
      else return;
      this.refreshEdit();
      return;
    }
    if (field === "cron") {
      if (matchesKey(data, Key.backspace)) draft.cron = draft.cron.slice(0, -1);
      else if (isPrintable(data) && draft.cron.length < 80) draft.cron += data;
      else return;
      this.refreshEdit();
    }
  }

  private refreshEdit(): void {
    this.cursorVisible = true;
    this.stopBlink();
    const draft = this.draft;
    if (this.mode === "edit" && draft) {
      const field = fieldNames(draft.type)[this.field];
      if (field === "value" || field === "cron") this.startBlink();
    }
    this.invalidate();
  }

  private startBlink(): void {
    if (this.blinkTimer !== undefined) return;
    this.blinkTimer = setInterval(() => {
      this.cursorVisible = !this.cursorVisible;
      this.invalidate();
      this.tui?.requestRender();
    }, this.blinkIntervalMs);
  }

  private stopBlink(): void {
    if (this.blinkTimer !== undefined) {
      clearInterval(this.blinkTimer);
      this.blinkTimer = undefined;
    }
  }

  private paint(color: ThemeColor, text: string): string {
    return this.theme ? this.theme.fg(color, text) : text;
  }

  private bold(text: string): string {
    return this.theme ? this.theme.bold(text) : text;
  }

  private renderList(width: number): string[] {
    const rows = this.rules.length === 0
      ? [this.paint("dim", "(没有策略，按 a 新增)")]
      : this.rules.map((rule, index) => {
        const selected = index === this.selected;
        const marker = selected ? this.paint("accent", "▶") : " ";
        const flag = rule.enabled
          ? this.paint("success", "[开]")
          : this.paint("muted", "[关]");
        const text = formatRule(rule);
        const label = selected ? this.paint("accent", text) : text;
        return `${marker} ${flag} ${label}`;
      });
    return this.frame(width, "自动压缩策略", rows, "↑↓选择  Space开关  e编辑  a新增  d删除  s保存  Esc取消");
  }

  private renderEdit(width: number): string[] {
    const draft = this.draft!;
    const fields = fieldNames(draft.type);
    const rows: string[] = [];
    for (const [index, name] of fields.entries()) {
      const focused = index === this.field;
      if (name === "value" || name === "cron") {
        rows.push(...this.renderInputBox(width, draft, name, focused));
      } else {
        rows.push(this.renderSwitchRow(draft, name, focused));
      }
    }
    const valid = draft.type === "cron"
      ? parseCron(draft.cron.trim()) !== undefined
      : Number.isInteger(Number(draft.value)) && Number(draft.value) > 0 && isTimeUnit(draft.unit);
    const hintText = draft.type === "cron"
      ? describeCron(draft.cron)
      : (valid ? "数值有效" : "请输入正整数");
    const hint = valid
      ? this.paint("success", `✓ ${hintText}`)
      : this.paint("error", `✗ ${hintText}`);
    rows.push(hint);
    return this.frame(width, draft.isNew ? "新增策略" : "编辑策略", rows, "←→/Tab切换  Enter确认  Esc返回");
  }

  private renderSwitchRow(draft: Draft, field: "type" | "unit", focused: boolean): string {
    const marker = focused ? this.paint("accent", "▶") : " ";
    const label = focused ? this.paint("accent", this.bold(fieldLabel(field))) : fieldLabel(field);
    const value = field === "type" ? draft.type : draft.unit;
    const token = `[ ${value} ]`;
    const padding = " ".repeat(Math.max(0, SWITCH_TOKEN_WIDTH - visibleWidth(token)));
    const styledToken = focused ? this.paint("accent", token) : token;
    return `${marker} ${label}  ${styledToken}${padding}  ${this.paint("dim", "(←/→ 切换)")}`;
  }

  private renderInputBox(width: number, draft: Draft, field: "value" | "cron", focused: boolean): string[] {
    const inner = Math.max(8, Math.min(width, PANEL_WIDTH)) - 4;
    const boxWidth = Math.max(4, inner - FIELD_PREFIX_WIDTH);
    const contentWidth = Math.max(0, boxWidth - 4);
    const indent = " ".repeat(FIELD_PREFIX_WIDTH);
    const marker = focused ? this.paint("accent", "▶") : " ";
    const label = focused ? this.paint("accent", this.bold(fieldLabel(field))) : fieldLabel(field);
    const prefixTop = `${marker} ${label}  `;
    const bColor: ThemeColor = focused ? "borderAccent" : "borderMuted";
    const border = (text: string) => this.paint(bColor, text);
    const top = `${prefixTop}${border(`┌${"─".repeat(Math.max(0, boxWidth - 2))}┐`)}`;
    const bottom = `${indent}${border(`└${"─".repeat(Math.max(0, boxWidth - 2))}┘`)}`;

    const raw = field === "value" ? draft.value : draft.cron;
    const placeholder = field === "value" ? "(空)" : "0 3 * * *";
    let textPart: string;
    if (raw.length === 0) {
      if (focused) {
        textPart = this.cursorVisible ? this.paint("accent", "▌") : " ";
      } else {
        const shown = truncateToWidth(placeholder, contentWidth, "", false);
        textPart = this.paint("dim", shown);
      }
    } else {
      const available = Math.max(0, contentWidth - (focused ? 1 : 0));
      const totalWidth = visibleWidth(raw);
      const shown = totalWidth > available
        ? sliceByColumn(raw, totalWidth - available, available, true)
        : raw;
      const cursor = focused ? (this.cursorVisible ? this.paint("accent", "▌") : " ") : "";
      textPart = `${shown}${cursor}`;
    }
    const used = visibleWidth(textPart);
    const padding = " ".repeat(Math.max(0, contentWidth - used));
    const middle = `${indent}${border("│")} ${textPart}${padding} ${border("│")}`;
    return [top, middle, bottom];
  }

  private frame(width: number, title: string, rows: string[], footer: string): string[] {
    const w = Math.max(8, Math.min(width, PANEL_WIDTH));
    const inner = w - 4;
    const total = Math.max(0, w - 2);
    const label = ` ${title} `;
    let top: string;
    if (visibleWidth(label) + 2 <= total) {
      const left = Math.floor((total - visibleWidth(label)) / 2);
      const right = total - visibleWidth(label) - left;
      top = this.paint("border", `┌${"─".repeat(left)}`)
        + this.paint("accent", this.bold(label))
        + this.paint("border", `${"─".repeat(right)}┐`);
    } else {
      top = this.paint("border", `┌${"─".repeat(total)}┐`);
    }
    const border = this.paint("border", "│");
    const line = (text: string) => `${border} ${truncateToWidth(text, inner, "...", true)} ${border}`;
    const separator = this.paint("border", `├${"─".repeat(total)}┤`);
    return [
      top,
      ...rows.map(line),
      separator,
      line(this.paint("dim", footer)),
      this.paint("border", `└${"─".repeat(total)}┘`),
    ];
  }
}

function fieldNames(type: AutoCompactType): Array<"type" | "value" | "unit" | "cron"> {
  return type === "cron" ? ["type", "cron"] : ["type", "value", "unit"];
}

function fieldLabel(field: "type" | "value" | "unit" | "cron"): string {
  if (field === "type") return "类型";
  if (field === "value") return "数值";
  if (field === "unit") return "单位";
  return "Cron";
}

function isPrintable(data: string): boolean {
  if (data.length !== 1) return false;
  const code = data.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e && code !== 0x7f;
}

function cycle<T>(values: readonly T[], current: T, direction: number): T {
  const index = values.indexOf(current);
  const next = (index < 0 ? 0 : index + direction) % values.length;
  return values[(next + values.length) % values.length]!;
}

function draftToRule(draft: Draft): AutoCompactRule | undefined {
  if (draft.type === "cron") {
    const cron = draft.cron.trim();
    if (!parseCron(cron)) return undefined;
    return { id: draft.id, enabled: draft.enabled, type: "cron", cron };
  }
  const value = Number(draft.value);
  if (!Number.isInteger(value) || value <= 0) return undefined;
  return { id: draft.id, enabled: draft.enabled, type: draft.type, value, unit: draft.unit };
}
