import { mkdtempSync, rmSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatUsageSummary, registerHud } from "./index.ts";

import { HUD_EVENTS } from "./protocol.ts";

const execGit = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: execGit }));

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

function visible(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

describe("用量摘要", () => {
  it("在命中率后显示会话时长", () => {
    expect(visible(formatUsageSummary(122_400, 0, 9 * 60_000 + 41_000))).toBe("Σ 122.4k ◎ 0% ✦ 9m 41s");
  });

  it("0 token 仍显示用量", () => {
    expect(visible(formatUsageSummary(0, 0, 0))).toBe("Σ 0 ◎ 0% ✦ 0ms");
  });

  it("没有有效时长时不显示时钟", () => {
    expect(visible(formatUsageSummary(1_500, 12.6))).toBe("Σ 1.5k ◎ 13%");
    expect(visible(formatUsageSummary(1_500, 12.6, Number.NaN))).toBe("Σ 1.5k ◎ 13%");
    expect(visible(formatUsageSummary(1_500_000, 100, -1))).toBe("Σ 1.5M ◎ 100%");
  });

  it("估算用量加 ~，未知用量显示问号", () => {
    expect(visible(formatUsageSummary(50_300, 98, undefined, true))).toBe("Σ ~50.3k ◎ 98%");
    expect(visible(formatUsageSummary(null, 98))).toBe("Σ ? ◎ 98%");
  });
});

describe("HUD 基础行", () => {
  const previousRuntime = process.env.XDG_RUNTIME_DIR;
  let runtimeDir = "";
  let widgets: string[][] = [];
  let hooks = new Map<string, Handler>();
  let ctx: ExtensionContext;
  const events = new Map<string, (value: unknown) => unknown>();

  afterEach(async () => {
    await hooks.get("session_shutdown")?.({}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (previousRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previousRuntime;
    if (runtimeDir) rmSync(runtimeDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  let idle = true;

  async function storedStatuses(): Promise<string[]> {
    const directory = join(runtimeDir, "taropi-hud");
    const names = (await readdir(directory).catch(() => [] as string[])).filter((name) => name.endsWith(".json"));
    return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(directory, name), "utf8")).status as string));
  }

  function lastText(): string {
    return visible(widgets.at(-1)?.join("\n") ?? "");
  }

  function startHud(getContextUsage: () => unknown, sessionManager: Record<string, unknown> = {}): void {
    idle = true;
    vi.useFakeTimers({ toFake: ["Date"] });
    runtimeDir = mkdtempSync(join(tmpdir(), "taropi-hud-"));
    process.env.XDG_RUNTIME_DIR = runtimeDir;
    widgets = [];
    hooks = new Map();
    events.clear();
    execGit.mockReset().mockImplementation((_command, _args, _options, callback) => callback(new Error("git disabled")));
    ctx = {
      mode: "tui",
      cwd: "/tmp/demo",
      model: { provider: "tencent-intranet", id: "gpt-6.1-sol" },
      isIdle: () => idle,
      hasPendingMessages: () => false,
      getContextUsage,
      sessionManager: { getSessionId: () => "session-1", ...sessionManager },
      ui: {
        setFooter: vi.fn(),
        setWidget: vi.fn((_key: string, content?: string[]) => {
          if (content) widgets.push(content);
        }),
        notify: vi.fn(),
      },
    } as unknown as ExtensionContext;
    registerHud({
      events: { on: (name: string, handler: (value: unknown) => unknown) => events.set(name, handler), emit: vi.fn() },
      registerCommand: vi.fn(),
      on: (event: string, handler: Handler) => {
        hooks.set(event, handler);
      },
    } as unknown as ExtensionAPI);
  }

  it("事件总线重绘遇到已失效的 mode getter 不会泄漏拒绝", async () => {
    startHud(() => undefined);
    await hooks.get("session_start")?.({}, ctx);
    const before = widgets.length;
    Object.defineProperty(ctx, "mode", { configurable: true, get() {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    } });
    try {
      await events.get(HUD_EVENTS.render)!(undefined);
      expect(widgets).toHaveLength(before);
    } finally {
      Object.defineProperty(ctx, "mode", { value: "tui" });
    }
  });

  it("关闭后即使 Git 结果迟到，也不会再读旧 ctx 或写 widget", async () => {
    const usage = vi.fn(() => undefined);
    startHud(usage);
    await hooks.get("session_start")?.({}, ctx);
    await vi.waitFor(() => expect(widgets.length).toBeGreaterThan(0));
    const before = widgets.length;
    usage.mockClear();
    let finishGit!: () => void;
    execGit.mockImplementationOnce((_command, _args, _options, callback) => {
      finishGit = () => callback(new Error("git disabled"));
    });
    const rendering = events.get(HUD_EVENTS.render)!(undefined);
    expect(finishGit).toBeTypeOf("function");
    await hooks.get("session_shutdown")?.({}, ctx);
    finishGit();
    await rendering;
    await new Promise((resolve) => setImmediate(resolve));
    expect(usage).not.toHaveBeenCalled();
    expect(widgets).toHaveLength(before);
  });

  it("会话开始后不显示 loop，时长紧跟命中率", async () => {
    startHud(() => ({ tokens: 122_400, percent: 12.2, contextWindow: 1_000_000 }));
    vi.setSystemTime(new Date("2026-11-03T12:00:00.000Z"));
    hooks.get("session_start")?.({}, ctx);
    vi.setSystemTime(new Date("2026-11-03T12:09:41.000Z"));

    await vi.waitFor(() => {
      expect(visible(widgets.at(-1)?.join("\n") ?? "")).toContain("Σ 122.4k ◎ 0% ✦ 9m 41s");
    });
    expect(hooks.has("turn_start")).toBe(false);
    expect(visible(widgets.at(-1)?.join("\n") ?? "")).not.toContain("loop");
  });

  it.each(["session_compact", "session_compact_failed"])("%s 后 Pi 才清除压缩标记时，状态文件恢复 idle", async (eventName) => {
    startHud(() => ({ tokens: 1, percent: 1, contextWindow: 1000 }));
    hooks.get("session_start")?.({}, ctx);
    await vi.waitFor(async () => expect(await storedStatuses()).toEqual(["idle"]));

    idle = false;
    hooks.get("session_before_compact")?.({}, ctx);
    await vi.waitFor(async () => expect(await storedStatuses()).toEqual(["working"]));
    hooks.get(eventName)?.({}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(await storedStatuses()).toEqual(["working"]);

    idle = true;
    await vi.waitFor(async () => expect(await storedStatuses()).toEqual(["idle"]));
  });

  it("session_shutdown 后延迟重查不再写状态文件", async () => {
    startHud(() => ({ tokens: 1, percent: 1, contextWindow: 1000 }));
    hooks.get("session_start")?.({}, ctx);
    await vi.waitFor(async () => expect(await storedStatuses()).toEqual(["idle"]));

    idle = false;
    hooks.get("session_compact")?.({}, ctx);
    await hooks.get("session_shutdown")?.({}, ctx);
    idle = true;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await storedStatuses()).toEqual([]);
  });

  it("上下文不可用时不显示用量和时长", async () => {
    startHud(() => {
      throw new Error("unavailable");
    });
    hooks.get("session_start")?.({}, ctx);
    await vi.waitFor(() => expect(widgets.length).toBeGreaterThan(0));
    const text = visible(widgets.at(-1)?.join("\n") ?? "");
    expect(text).not.toContain("Σ");
    expect(text).not.toContain("✦");
    expect(text).not.toContain("loop");
  });

  it("压缩后 usage 为空时显示递增估算，真实用量返回后恢复精确值", async () => {
    const usage: { tokens: number | null; percent: number | null; contextWindow: number } = {
      tokens: null,
      percent: null,
      contextWindow: 500_000,
    };
    const entries = [{ id: "system" }, { id: "user" }];
    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: "s".repeat(400) },
      { role: "user", content: "u".repeat(400) },
    ];
    startHud(() => usage, {
      getLeafId: () => "leaf-1",
      getEntries: () => entries,
      buildSessionProjection: () => ({ messages }),
    });
    hooks.get("session_start")?.({}, ctx);
    await vi.waitFor(() => {
      expect(lastText()).toContain("~0.0% (500k)");
      expect(lastText()).toContain("Σ ~200");
    });

    hooks.get("turn_end")?.({ message: { usage: { input: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } } }, ctx);
    await vi.waitFor(() => expect(widgets.length).toBeGreaterThan(1));
    expect(lastText()).toContain("Σ ~200");

    messages.push({ role: "assistant", content: [{ type: "text", text: "a".repeat(4000) }] });
    entries.push({ id: "assistant" });
    hooks.get("turn_end")?.({ message: { usage: { input: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } } }, ctx);
    await vi.waitFor(() => {
      expect(lastText()).toContain("~0.2% (500k)");
      expect(lastText()).toContain("Σ ~1.2k");
    });

    usage.tokens = 52_400;
    usage.percent = 10.5;
    entries.push({ id: "stop" });
    hooks.get("turn_end")?.({ message: { usage: { input: 100, cacheRead: 50, cacheWrite: 0, totalTokens: 52_400 } } }, ctx);
    await vi.waitFor(() => {
      const text = lastText();
      expect(text).toContain("10.5% (500k)");
      expect(text).toContain("Σ 52.4k");
      expect(text).not.toContain("~");
    });
  });

  it("投影不可用时显示问号而不是 0", async () => {
    startHud(() => ({ tokens: null, percent: null, contextWindow: 500_000 }), {
      buildSessionProjection: () => {
        throw new Error("projection unavailable");
      },
    });
    hooks.get("session_start")?.({}, ctx);
    await vi.waitFor(() => {
      const text = lastText();
      expect(text).toContain("? (500k)");
      expect(text).toContain("Σ ?");
      expect(text).not.toContain("0.0%");
      expect(text).not.toContain("Σ 0");
    });
  });

  it("session_tree 重绘、清空估算缓存，并按条目重建命中率", async () => {
    const state = {
      leafId: "leaf-a",
      entries: [
        { id: "1" },
        { type: "message", message: { role: "assistant", usage: { input: 100, cacheRead: 300, cacheWrite: 0 } } },
      ] as unknown[],
      messages: [{ role: "user", content: "a".repeat(400) }] as Array<Record<string, unknown>>,
    };
    startHud(() => ({ tokens: null, percent: null, contextWindow: 10_000 }), {
      getLeafId: () => state.leafId,
      getEntries: () => state.entries,
      buildSessionProjection: () => ({ messages: state.messages }),
    });
    hooks.get("session_start")?.({}, ctx);
    await vi.waitFor(() => {
      expect(lastText()).toContain("Σ ~100");
      expect(lastText()).toContain("◎ 75%");
    });

    state.messages = [{ role: "user", content: "b".repeat(800) }];
    hooks.get("session_tree")?.({}, ctx);
    await vi.waitFor(() => expect(lastText()).toContain("Σ ~200"));
    expect(lastText()).toContain("◎ 75%");

    state.entries = [
      { type: "message", message: { role: "assistant", usage: { input: 100, cacheRead: 0, cacheWrite: 0 } } },
    ];
    state.messages = [{ role: "user", content: "c".repeat(400) }];
    hooks.get("session_tree")?.({}, ctx);
    await vi.waitFor(() => {
      expect(lastText()).toContain("Σ ~100");
      expect(lastText()).toContain("◎ 0%");
    });
  });

  it("session_compact 清空估算缓存并按新投影重绘", async () => {
    const messages: Array<Record<string, unknown>> = [{ role: "user", content: "a".repeat(400) }];
    startHud(() => ({ tokens: null, percent: null, contextWindow: 10_000 }), {
      getLeafId: () => "leaf-1",
      getEntries: () => [{ id: "1" }],
      buildSessionProjection: () => ({ messages }),
    });
    hooks.get("session_start")?.({}, ctx);
    await vi.waitFor(() => expect(lastText()).toContain("Σ ~100"));

    messages.splice(0, messages.length, { role: "user", content: "b".repeat(800) });
    hooks.get("session_compact")?.({}, ctx);
    await vi.waitFor(() => expect(lastText()).toContain("Σ ~200"));
  });
});
