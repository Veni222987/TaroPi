import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { registerAutoCompact } from "./index.ts";
import { readRegistryEntry, writeRegistryEntry } from "./registry.ts";
import { AUTO_COMPACT_ENTRY } from "./types.ts";

vi.mock("./crontab.ts", () => ({ ensureScannerCron: async () => ({ status: "unchanged" }) }));
vi.mock("./compactor.ts", () => ({
  compactUsingCuprum: ({ preparation }: { preparation: { firstKeptEntryId: string; tokensBefore: number } }) => ({
    compaction: { ...preparation, summary: "测试摘要" },
  }),
}));

it("真实 AgentSession 的请求前缀只追加，reload 后过期倒计时补压一次", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "taropi-compact-sdk-"));
  const agentDir = join(cwd, "agent");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("XDG_RUNTIME_DIR", join(cwd, "runtime"));
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const requests: Message[][] = [];
  const responses: AssistantMessage[] = [];
  modelRuntime.registerProvider("compact-test", {
    api: "anthropic-messages", apiKey: "test-key", baseUrl: "https://invalid.example",
    models: [{ id: "demo", name: "Demo", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1_000 }],
    streamSimple: (model, context) => {
      requests.push(structuredClone(context.messages));
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: [{ type: "text", text: "回复 ".repeat(100) }], stopReason: "stop", timestamp: Date.now(),
        usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 300, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      responses.push(structuredClone(message));
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
      return stream;
    },
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false }, cacheWarming: "off" });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
    noThemes: true, noPromptTemplates: true, noContextFiles: true, extensionFactories: [registerAutoCompact] });
  await resourceLoader.reload();
  const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
  const rule = { id: "i", enabled: true, type: "idle", value: 30, unit: "m" };
  sessionManager.appendCustomEntry(AUTO_COMPACT_ENTRY, { rules: [rule] });
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, sessionManager, resourceLoader,
    model: modelRuntime.getModel("compact-test", "demo"), noTools: "all" });
  const errors: string[] = [];
  const sessionId = sessionManager.getSessionId();
  try {
    await session.bindExtensions({ mode: "rpc", onError: (error) => errors.push(error.error) });
    await session.prompt("第一轮 ".repeat(100));
    const first = (await readRegistryEntry(sessionId))!;
    expect(first.rules[0]?.nextAt).toBe(first.lastActiveAt! + 30 * 60_000);
    await session.prompt("第二轮 ".repeat(100));
    expect(requests[1]?.slice(0, requests[0]!.length)).toEqual(requests[0]);
    expect(requests[1]?.[requests[0]!.length]).toMatchObject(responses[0]!);
    expect(sessionManager.getEntries().filter((entry) => entry.type === "custom").map((entry) => entry.customType)).toEqual([AUTO_COMPACT_ENTRY]);

    const latest = (await readRegistryEntry(sessionId))!;
    await writeRegistryEntry({ ...latest, rules: latest.rules.map((rule) => ({ ...rule, nextAt: Date.now() - 1 })) });
    await session.reload();
    await vi.waitFor(async () => {
      expect((await readRegistryEntry(sessionId))?.rules[0]?.nextAt).toBeNull();
      expect(session.isIdle).toBe(true);
    });
    await session.reload();
    expect(sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
});
