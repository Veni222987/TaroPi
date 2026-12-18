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
