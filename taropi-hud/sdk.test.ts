import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
  ModelRuntime, SessionManager, SettingsManager,
  type CreateAgentSessionRuntimeFactory, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createHudClient, type HudPanelHandle } from "./api.ts";
import { registerHud } from "./index.ts";
import { HUD_EVENTS } from "./protocol.ts";

it("真实 Pi 重载和替换会话后，迟到的 HUD 刷新不发回执或读写旧会话", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "taropi-hud-sdk-"));
  const agentDir = join(cwd, "agent");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("XDG_RUNTIME_DIR", join(cwd, "runtime"));
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const contexts: ExtensionContext[] = [];
  const handles: HudPanelHandle[] = [];
  const errors: string[] = [];
  const replies: unknown[] = [];
  const setWidget = vi.fn();
  const notify = vi.fn();
  let externalRefresh: (() => Promise<string>) | undefined;
  let commandRefresh: (() => Promise<string>) | undefined;
  const registerPanel = (pi: ExtensionAPI): void => {
    const label = `panel-${handles.length}`;
    handles.push(createHudClient(pi).register({
      key: "test-panel",
      refresh: ({ reason }) => {
        if (reason === "external" && externalRefresh) return externalRefresh();
        if (reason === "command" && commandRefresh) return commandRefresh();
        return label;
      },
      render: ({ value }) => value ? [value] : [],
    }));
    pi.on("session_start", (_event, ctx) => { contexts.push(ctx); });
    pi.events.on(HUD_EVENTS.refreshResult, (value) => { replies.push(value); });
  };
  const settingsManager = SettingsManager.inMemory();
  const factory: CreateAgentSessionRuntimeFactory = async ({ sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd, agentDir, settingsManager, modelRuntime,
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true,
        noContextFiles: true, extensionFactories: [registerHud, registerPanel] },
    });
    const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, noTools: "all" });
    return { ...result, services, diagnostics: services.diagnostics };
  };
  const runtime = await createAgentSessionRuntime(factory, { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) });
  const bind = async (): Promise<void> => runtime.session.bindExtensions({
    mode: "tui", uiContext: { setFooter: vi.fn(), setWidget, notify } as unknown as ExtensionUIContext,
    onError: (error) => errors.push(error.error),
  });

  try {
    runtime.setRebindSession(bind);
    await bind();
    const expectPanel = (label: string): void => {
      expect(setWidget.mock.calls.at(-1)?.[1]).toContain(label);
    };
    await vi.waitFor(() => expectPanel("panel-0"));

    const blockedExternal = deferred<string>();
    const externalStarted = deferred<void>();
    externalRefresh = () => { externalStarted.resolve(); return blockedExternal.promise; };
    const pending = handles[0]!.refresh();
    await externalStarted.promise;
    await runtime.session.reload();
    await pending;
    expect(() => contexts[0]!.mode).toThrow("extension ctx is stale");
    expect(() => handles[0]!.render()).not.toThrow();
    await vi.waitFor(() => expectPanel("panel-1"));
    blockedExternal.resolve("旧会话不显示");
    externalRefresh = undefined;
    await new Promise((resolve) => setImmediate(resolve));
    expectPanel("panel-1");
    expect(replies).toEqual([]);
    await handles[1]!.refresh();
    expect(replies).toHaveLength(1);

    const oldSession = runtime.session;
    const started = deferred<void>();
    const blockedCommand = deferred<string>();
    commandRefresh = () => { started.resolve(); return blockedCommand.promise; };
    const running = oldSession.prompt("/hud-fresh");
    await started.promise;
    await runtime.newSession();
    expect(() => contexts[1]!.mode).toThrow("extension ctx is stale");
    blockedCommand.resolve("旧命令不显示");
    commandRefresh = undefined;
    await running;
    await vi.waitFor(() => expectPanel("panel-2"));
    expect(notify).not.toHaveBeenCalled();
    await runtime.session.prompt("/hud-fresh");
    expect(notify).toHaveBeenCalledWith("HUD 已刷新", "info");
    expect(errors).toEqual([]);
  } finally {
    await runtime.dispose();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}
