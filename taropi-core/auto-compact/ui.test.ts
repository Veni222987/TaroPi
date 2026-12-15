import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AutoCompactRule } from "./types.ts";
import { AutoCompactPanel } from "./ui.ts";

const existing: AutoCompactRule = { id: "old", enabled: true, type: "every", value: 30, unit: "m" };
const RIGHT = "\x1b[C";
const DOWN = "\x1b[B";
const BACKSPACE = "\x7f";
const ENTER = "\r";
const ESCAPE = "\x1b";
const SPACE = " ";

function press(panel: AutoCompactPanel, ...keys: string[]): void {
  for (const key of keys) panel.handleInput(key);
}

function plain(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

describe("自动压缩面板", () => {
  it("展示已有策略，支持启停、删除和保存", () => {
    const done = vi.fn();
    const panel = new AutoCompactPanel([existing], done);
    expect(panel.render(40).join("\n")).toContain("每隔 30m");
    press(panel, SPACE, "d", "s");
    expect(done).toHaveBeenLastCalledWith([]);
  });

  it("新增 every 时可切换单位，cron 只保留表达式并校验", () => {
    const done = vi.fn();
    const panel = new AutoCompactPanel([], done);
    press(panel, "a", RIGHT, DOWN, BACKSPACE, BACKSPACE, "3", "0", "0", DOWN, RIGHT, ENTER);
    expect(panel.render(80).join("\n")).toContain("闲置 300h");
    press(panel, "a", RIGHT, RIGHT, DOWN);
    for (let index = 0; index < 12; index += 1) panel.handleInput(BACKSPACE);
    for (const char of "0 3 * * *") panel.handleInput(char);
    panel.handleInput(ENTER);
    expect(panel.render(80).join("\n")).toContain("cron 0 3 * * *");
    press(panel, ESCAPE);
    expect(done).toHaveBeenLastCalledWith(null);
  });

  it("非法 cron 不能写回列表", () => {
    const done = vi.fn();
    const panel = new AutoCompactPanel([], done);
    press(panel, "a", RIGHT, RIGHT, DOWN, "x");
    panel.handleInput(ENTER);
    expect(panel.render(80).join("\n")).toContain("表达式无效");
    panel.handleInput(ESCAPE);
    panel.handleInput("s");
    expect(done).toHaveBeenCalledWith([]);
  });

  it("编辑页为数值和 Cron 渲染盒式输入框并高亮聚焦边框", () => {
    const fg = vi.fn((_color: string, text: string) => `\x1b[36m${text}\x1b[0m`);
    const done = vi.fn();
    const panel = new AutoCompactPanel([], done, { theme: { fg: fg as never, bold: (text) => text } });
    panel.handleInput("a");
    panel.handleInput(DOWN);
    const valueView = panel.render(80).join("\n");
    const valuePlain = plain(valueView);
    expect(valuePlain).toContain("▶ 数值  ┌");
    expect(valuePlain).toContain("│");
    expect(valuePlain).toContain("└");
    expect(valuePlain).toContain("▌");
    expect(fg).toHaveBeenCalledWith("borderAccent", expect.any(String));
    expect(fg).toHaveBeenCalledWith("accent", expect.any(String));

    press(panel, ESCAPE, "a", RIGHT, RIGHT, DOWN);
    for (const char of "0 3 * * *") panel.handleInput(char);
    const cronView = plain(panel.render(80).join("\n"));
    expect(cronView).toContain("Cron");
    expect(cronView).toContain("0 3 * * *");
    expect(cronView).toContain("└");
    expect(cronView).toContain("✓");
    panel.dispose();
  });

  it("输入框光标定时闪烁并在输入后恢复可见，关闭后停止重绘", () => {
    vi.useFakeTimers();
    try {
      const requestRender = vi.fn();
      const done = vi.fn();
      const panel = new AutoCompactPanel([], done, { blinkIntervalMs: 100, tui: { requestRender } });
      panel.handleInput("a");
      panel.handleInput(DOWN);
      expect(panel.render(80).join("\n")).toContain("▌");

      vi.advanceTimersByTime(100);
      expect(requestRender).toHaveBeenCalledTimes(1);
      expect(panel.render(80).join("\n")).not.toContain("▌");

      vi.advanceTimersByTime(100);
      expect(requestRender).toHaveBeenCalledTimes(2);
      expect(panel.render(80).join("\n")).toContain("▌");

      panel.handleInput("1");
      expect(panel.render(80).join("\n")).toContain("▌");
      vi.advanceTimersByTime(99);
      expect(requestRender).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(1);
      expect(requestRender).toHaveBeenCalledTimes(3);

      panel.handleInput(ESCAPE);
      vi.advanceTimersByTime(1000);
      expect(requestRender).toHaveBeenCalledTimes(3);

      panel.handleInput("a");
      panel.handleInput(DOWN);
      panel.dispose();
      vi.advanceTimersByTime(1000);
      expect(requestRender).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("窄屏和超长 Cron 下每行不超过可用宽度", () => {
    const fg = vi.fn((_color: string, text: string) => `\x1b[36m${text}\x1b[0m`);
    const done = vi.fn();
    const panel = new AutoCompactPanel([], done, { theme: { fg: fg as never, bold: (text) => text } });
    panel.handleInput("a");
    panel.handleInput(RIGHT);
    panel.handleInput(RIGHT);
    panel.handleInput(DOWN);
    for (const char of "1234567890 1234567890 1234567890 1234567890 1234567890 1234567890") panel.handleInput(char);
    for (const line of panel.render(40)) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(40);
    }
    const view = panel.render(40).join("\n");
    expect(view).toContain("└");
    expect(view).toContain("│");
    panel.dispose();
  });
});
