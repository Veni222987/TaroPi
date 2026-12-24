import { stat } from "node:fs/promises";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { registerFastResume } from "./index.ts";

vi.mock("node:fs/promises", async (original) => ({
  ...await original<typeof import("node:fs/promises")>(), stat: vi.fn(),
}));

function setup(mode: ExtensionCommandContext["mode"] = "tui") {
  const api = { registerCommand: vi.fn<ExtensionAPI["registerCommand"]>(),
    registerShortcut: vi.fn<ExtensionAPI["registerShortcut"]>(), sendUserMessage: vi.fn<ExtensionAPI["sendUserMessage"]>() };
  registerFastResume(api as unknown as ExtensionAPI);
  const custom = vi.fn<() => Promise<string | undefined>>().mockResolvedValue(undefined);
  const notify = vi.fn();
  const ctx = { mode, hasUI: mode === "tui", isIdle: vi.fn(() => true), hasPendingMessages: vi.fn(() => false),
    ui: { custom, notify }, switchSession: vi.fn(),
    sessionManager: { getSessionFile: () => "/live.jsonl", getCwd: () => "/project", getSessionDir: () => "/sessions" },
  };
  const command = () => api.registerCommand.mock.calls[0]![1].handler("", ctx as unknown as ExtensionCommandContext);
  const shortcut = () => api.registerShortcut.mock.calls[0]![1].handler(ctx as unknown as ExtensionCommandContext);
  return { api, ctx, command, shortcut, custom, notify };
}

describe("快速恢复入口", () => {
  it("注册名称和快捷键，在空闲时转调扩展命令", async () => {
    const { api, shortcut } = setup();
    expect(api.registerCommand.mock.calls[0]?.[0]).toBe("fast-resume");
    expect(api.registerShortcut.mock.calls[0]?.[0]).toBe("ctrl+r");
    await shortcut();
    expect(api.sendUserMessage).toHaveBeenCalledExactlyOnceWith("/fast-resume", { expandPromptTemplates: true });
  });

  it("无 UI、生成中或消息待处理时不启动选择器", async () => {
    const headless = setup("rpc");
    await headless.command();
    await headless.shortcut();
    expect(headless.custom).not.toHaveBeenCalled();
    expect(headless.api.sendUserMessage).not.toHaveBeenCalled();
    const busy = setup();
    busy.ctx.isIdle.mockReturnValueOnce(false);
    await busy.shortcut();
    busy.ctx.hasPendingMessages.mockReturnValueOnce(true);
    await busy.command();
    expect(busy.notify).toHaveBeenCalledTimes(2);
    expect(busy.api.sendUserMessage).not.toHaveBeenCalled();
    expect(busy.custom).not.toHaveBeenCalled();
  });

  it("打开时不重入，取消和选中当前会话不切换，选其他会话走 Pi 原生 API", async () => {
    const { ctx, command, shortcut, custom, api, notify } = setup();
    let close: (value: undefined) => void = () => {};
    custom.mockReturnValueOnce(new Promise<string | undefined>((resolve) => { close = resolve; }));
    const initial = command();
    await command();
    await shortcut();
    expect(custom).toHaveBeenCalledTimes(1);
    expect(api.sendUserMessage).not.toHaveBeenCalled();
    close(undefined);
    await initial;
    custom.mockResolvedValueOnce("/live.jsonl");
    await command();
    expect(ctx.switchSession).not.toHaveBeenCalled();
    custom.mockResolvedValueOnce("/gone.jsonl");
    vi.mocked(stat).mockRejectedValueOnce(new Error("gone"));
    await command();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("不可用"), "warning");
    expect(ctx.switchSession).not.toHaveBeenCalled();
    custom.mockResolvedValueOnce("/other.jsonl");
    vi.mocked(stat).mockResolvedValueOnce({ isFile: () => true } as Awaited<ReturnType<typeof stat>>);
    await command();
    expect(ctx.switchSession).toHaveBeenCalledExactlyOnceWith("/other.jsonl");
  });
});

describe("子会话联动", () => {
  function setupWithSubAgents() {
    const api = { registerCommand: vi.fn<ExtensionAPI["registerCommand"]>(),
      registerShortcut: vi.fn<ExtensionAPI["registerShortcut"]>(), sendUserMessage: vi.fn<ExtensionAPI["sendUserMessage"]>() };
    const openView = vi.fn(async () => "main" as "main" | "picker");
    const findRun = vi.fn((file: string) => file === "/child.jsonl" ? { id: "run-1" } : undefined);
    const subAgents = { sessionFiles: () => ["/child.jsonl"], findRun, hasTrackedRuns: () => true, openView };
    registerFastResume(api as unknown as ExtensionAPI, { subAgents });
    const custom = vi.fn<() => Promise<string | undefined>>().mockResolvedValue(undefined);
    const notify = vi.fn();
    const ctx = { mode: "tui", hasUI: true, isIdle: vi.fn(() => true), hasPendingMessages: vi.fn(() => false),
      ui: { custom, notify }, switchSession: vi.fn(),
      sessionManager: { getSessionFile: () => "/live.jsonl", getCwd: () => "/project", getSessionDir: () => "/sessions" },
    };
    const command = () => api.registerCommand.mock.calls[0]![1].handler("", ctx as unknown as ExtensionCommandContext);
    const shortcut = () => api.registerShortcut.mock.calls[0]![1].handler(ctx as never);
    return { api, ctx, command, shortcut, custom, notify, openView, findRun };
  }

  it("有子会话时主会话忙碌仍可打开选择器，选中子会话直接打开实时视图", async () => {
    const { ctx, shortcut, custom, openView, api, notify } = setupWithSubAgents();
    ctx.isIdle.mockReturnValue(false);
    custom.mockResolvedValueOnce("/child.jsonl");
    await shortcut();
    expect(custom).toHaveBeenCalledTimes(1);
    expect(openView).toHaveBeenCalledWith(ctx, { id: "run-1" });
    expect(api.sendUserMessage).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("忙碌时选中普通会话只提示等待，空闲时转交命令再切换", async () => {
    const { ctx, shortcut, command, custom, api, notify } = setupWithSubAgents();
    ctx.isIdle.mockReturnValue(false);
    custom.mockResolvedValueOnce("/other.jsonl");
    await shortcut();
    expect(notify).toHaveBeenCalledWith("等待当前会话空闲后再切换", "info");
    expect(api.sendUserMessage).not.toHaveBeenCalled();

    ctx.isIdle.mockReturnValue(true);
    custom.mockResolvedValueOnce("/other.jsonl");
    await shortcut();
    expect(api.sendUserMessage).toHaveBeenCalledExactlyOnceWith("/fast-resume", { expandPromptTemplates: true });
    vi.mocked(stat).mockResolvedValueOnce({ isFile: () => true } as Awaited<ReturnType<typeof stat>>);
    await command();
    expect(ctx.switchSession).toHaveBeenCalledExactlyOnceWith("/other.jsonl");
  });

  it("命令选择子会话打开视图，视图返回 picker 时可继续选择", async () => {
    const { ctx, command, custom, openView } = setupWithSubAgents();
    custom.mockResolvedValueOnce("/child.jsonl");
    openView.mockResolvedValueOnce("picker");
    custom.mockResolvedValueOnce("/child.jsonl");
    openView.mockResolvedValueOnce("main");
    await command();
    expect(openView).toHaveBeenCalledTimes(2);
    expect(ctx.switchSession).not.toHaveBeenCalled();
  });
});
