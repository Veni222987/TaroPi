import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createEventBus, type CompactOptions, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type InputEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as configModule from "./config.ts";
import { findActivePlan } from "./file.ts";
import * as runtimeModule from "./runtime.ts";
import * as titleModule from "./title.ts";
import { PlanWorkflow, type PlanSubAgentCoordinator } from "./workflow.ts";

const PLAN = "计划标题：多端实现\n\n### 方案总览\n分工\n\n1. 实现接口\n\n### 验证方案\n测试\n\n### 风险与取舍\n无";
const originalLoad = configModule.loadPlanConfig;
const directories: string[] = [];

beforeEach(() => {
	vi.spyOn(configModule, "loadPlanConfig").mockImplementation(() => originalLoad("/nonexistent-plan-config.json"));
	vi.spyOn(titleModule, "generatePlanTitle").mockResolvedValue("任务");
	vi.spyOn(runtimeModule, "switchPlanModel").mockResolvedValue(undefined);
});
afterEach(() => {
	vi.restoreAllMocks();
	for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function setup() {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "plan-agents-"));
	directories.push(cwd);
	const sessionFile = path.join(cwd, "session-a.jsonl");
	fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "session-a", timestamp: new Date().toISOString(), cwd })}\n`);
	const order: string[] = [];
	const api = {
		sendUserMessage: vi.fn(), sendMessage: vi.fn((message: { content?: string }, _options?: { triggerTurn?: boolean; deliverAs?: string }) => { order.push(`send:${String(message.content).includes("当前阶段：implementing") ? "implementing" : "other"}`); }),
		setModel: vi.fn(), setActiveTools: vi.fn(), appendEntry: vi.fn(), registerTool: vi.fn(), registerCommand: vi.fn(),
		registerMessageRenderer: vi.fn(), on: vi.fn(), events: createEventBus(),
		getSettings: vi.fn(() => undefined), getCommands: vi.fn(() => []),
	};
	const select = vi.fn<ExtensionContext["ui"]["select"]>(async () => "开始实施");
	const notify = vi.fn();
	const compact = vi.fn<(options?: CompactOptions) => void>();
	const ctx = {
		cwd, mode: "rpc", hasUI: true, ui: { notify, select, input: vi.fn() }, abort: vi.fn(),
		sessionManager: { getSessionId: () => "session-a", getSessionFile: () => sessionFile, getHeader: () => null, getBranch: () => [] },
		compact, waitForIdle: vi.fn(async () => undefined), isIdle: () => true, hasPendingMessages: () => false,
		model: { provider: "test", id: "impl" },
	} as unknown as ExtensionCommandContext;
	const active: { name: string }[] = [];
	const coordinator: PlanSubAgentCoordinator = {
		dispatch: vi.fn(async (options: Parameters<PlanSubAgentCoordinator["dispatch"]>[0]) => {
			order.push("dispatch");
			expect(options.assignments).toHaveLength(1);
			for (const item of options.assignments) {
				if (!active.some((run) => run.name === item.name)) active.push({ name: item.name });
			}
			return options.assignments.map((item) => ({ name: item.name, status: "running" }));
		}),
		activeRuns: vi.fn(() => active),
		stopForSession: vi.fn(async () => { order.push("stop"); }),
	};
	const workflow = new PlanWorkflow(api as unknown as ExtensionAPI, vi.fn(), coordinator);
	workflow.restore(ctx);
	return { workflow, ctx, api, select, notify, compact, coordinator, order, active, cwd, sessionFile };
}

async function drain(): Promise<void> {
	for (let i = 0; i < 8; i++) await Promise.resolve();
}

const userInput = (text: string): InputEvent => ({ type: "input", source: "interactive", text });
const agent = { name: "后端", cwd: "/repo/backend", task: "实现接口", branch: "feat/api" };

describe("plan 携带子会话分工", () => {
	it("校验 agents，确认框只列名称与分支，计划文件保存分工", async () => {
		const { workflow, ctx, select, cwd } = setup();
		await workflow.enter("多端任务", ctx);
		const sameDir = { name: "记录", cwd, task: "写文档" };
		const result = await workflow.dispatch({ action: "submit", text: PLAN, agents: [sameDir, agent] }, ctx);
		expect(result.terminate).toBe(true);
		expect(workflow.state).toMatchObject({ phase: "implementing", pendingLaunch: true, agents: [sameDir, agent], agentsDispatched: false });
		const title = select.mock.calls.at(-1)?.[0] ?? "";
		const agentLine = title.split("\n").find((line) => line.startsWith("子会话（确认并压缩后派发）："));
		expect(agentLine).toBe("子会话（确认并压缩后派发）：记录、后端（feat/api）");
		expect(agentLine).not.toContain("/repo/backend");
		const file = workflow.state.planFile!;
		const content = fs.readFileSync(file.path, "utf8");
		expect(content).toContain("### 子会话分工");
		expect(content).toContain("- **记录**：写文档");
		expect(content).toContain("agents: [");
		expect(findActivePlan(cwd, "session-a")?.file.metadata).toMatchObject({ agents: [sameDir, agent], agentsDispatched: false });
		expect(findActivePlan(cwd, "session-a")?.planText).toContain("### 子会话分工");
	});

	it("确认后先压缩，再切实施模型，派发子会话，最后下发实施规则且不重复派发", async () => {
		const { workflow, ctx, api, compact, coordinator, order, cwd, active } = setup();
		await workflow.enter("多端任务", ctx);
		await workflow.dispatch({ action: "submit", text: PLAN, agents: [agent] }, ctx);
		workflow.settled(ctx, false);
		expect(compact).toHaveBeenCalledTimes(1);
		compact.mock.calls[0]?.[0]?.onComplete?.({ summary: "摘要", firstKeptEntryId: "entry", tokensBefore: 1 });
		await drain();
		expect(coordinator.dispatch).toHaveBeenCalledTimes(1);
		expect(workflow.state).toMatchObject({ phase: "implementing", pendingLaunch: false, agentsDispatched: true });
		expect(order.indexOf("dispatch")).toBeLessThan(order.indexOf("send:implementing"));
		const implementing = api.sendMessage.mock.calls.find(([message]) => String(message.content).includes("当前阶段：implementing"))?.[0];
		expect(implementing?.content).toContain("子会话分工（已派发");
		expect(implementing?.content).toContain("「后端」/repo/backend");
		const launch = api.sendMessage.mock.calls.find(([message]) => String(message.content).includes("当前阶段：implementing"));
		expect(launch?.[1]).toEqual({ triggerTurn: false });
		expect(launch?.[0]).toMatchObject({ details: { status: "🧭 plan 已进入实施阶段，等待 1 个子会话完成后回归验证" } });
		expect(workflow.blockReason("edit", "session-a")).toContain("「后端」");
		expect(workflow.blockReason("write", "session-a")).toContain("等待全部完成");
		expect(workflow.blockReason("read", "session-a")).toBeUndefined();
		expect(workflow.blockReason("bash", "session-a")).toBeUndefined();
		expect((await workflow.dispatch({ action: "status" }, ctx)).text).toContain("仍在运行的子会话：「后端」");
		active.length = 0;
		expect(workflow.blockReason("write", "session-a")).toBeUndefined();
		expect((await workflow.dispatch({ action: "status" }, ctx)).text).toContain("可以回归验证或接手未完成部分");
		expect(findActivePlan(cwd, "session-a")?.file.metadata).toMatchObject({ agentsDispatched: true });

		workflow.restore(ctx);
		workflow.settled(ctx, false);
		await workflow.input(userInput("继续"), ctx);
		expect(coordinator.dispatch).toHaveBeenCalledTimes(1);
	});

	it("恢复待启动检查点时在下一条输入前派发一次", async () => {
		const { workflow, ctx, api, coordinator, cwd } = setup();
		await workflow.enter("多端任务", ctx);
		await workflow.dispatch({ action: "submit", text: PLAN, agents: [agent] }, ctx);
		workflow.invalidate();
		workflow.restore(ctx);
		expect(workflow.state).toMatchObject({ pendingLaunch: true, agentsDispatched: false });
		expect(await workflow.input(userInput("继续"), ctx)).toBeUndefined();
		expect(coordinator.dispatch).toHaveBeenCalledTimes(1);
		expect(workflow.state).toMatchObject({ pendingLaunch: false, agentsDispatched: true });
		await workflow.input(userInput("再继续"), ctx);
		expect(coordinator.dispatch).toHaveBeenCalledTimes(1);
		expect(api.sendMessage.mock.calls.at(-1)?.[0].content).toContain("1. 实现接口");
		expect(api.sendMessage.mock.calls.at(-1)?.[1]).toMatchObject({ triggerTurn: false });
		expect(workflow.blockReason("write", "session-a")).toContain("「后端」");
	});

	it("全部派发失败时立即触发主会话接手实施", async () => {
		const { workflow, ctx, api, coordinator, compact } = setup();
		vi.mocked(coordinator.dispatch).mockImplementationOnce(async () => [{ name: "后端", status: "failed", error: "目录不存在" }]);
		await workflow.enter("多端任务", ctx);
		await workflow.dispatch({ action: "submit", text: PLAN, agents: [agent] }, ctx);
		workflow.settled(ctx, false);
		compact.mock.calls[0]?.[0]?.onComplete?.({ summary: "摘要", firstKeptEntryId: "entry", tokensBefore: 1 });
		await drain();
		const launch = api.sendMessage.mock.calls.find(([message]) => String(message.content).includes("当前阶段：implementing"));
		expect(launch?.[1]).toMatchObject({ deliverAs: "followUp", triggerTurn: true });
		expect(launch?.[0]).toMatchObject({ details: { status: "🧭 plan 已进入实施阶段" } });
		expect(String(launch?.[0].content)).toContain("派发失败");
		expect(workflow.blockReason("write", "session-a")).toBeUndefined();
	});

	it("恢复已派发计划时提示由主会话核对并回归", async () => {
		const { workflow, ctx, notify, coordinator, compact } = setup();
		await workflow.enter("多端任务", ctx);
		await workflow.dispatch({ action: "submit", text: PLAN, agents: [agent] }, ctx);
		workflow.settled(ctx, false);
		compact.mock.calls[0]?.[0]?.onComplete?.({ summary: "摘要", firstKeptEntryId: "entry", tokensBefore: 1 });
		await drain();
		vi.mocked(coordinator.activeRuns).mockReturnValue([]);
		workflow.restore(ctx);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("输入任意内容后由主会话核对已有改动、补完并回归验证"), "info");
	});

	it("仍有子会话运行时拒绝 complete，exit 先停止全部子会话", async () => {
		const { workflow, ctx, coordinator, active } = setup();
		await workflow.enter("多端任务", ctx);
		await workflow.dispatch({ action: "submit", text: PLAN, agents: [agent] }, ctx);
		workflow.settled(ctx, false);
		const options = (ctx.compact as unknown as { mock: { calls: Array<[{ onComplete?: (result: unknown) => void }]> } }).mock.calls[0]?.[0];
		options?.onComplete?.({ summary: "摘要", firstKeptEntryId: "entry", tokensBefore: 1 });
		await drain();
		active.push({ name: "后端" });
		await expect(workflow.dispatch({ action: "complete", text: "完成" }, ctx)).rejects.toThrow("「后端」");
		await workflow.dispatch({ action: "exit" }, ctx);
		expect(coordinator.stopForSession).toHaveBeenCalledWith("session-a");
		expect(workflow.state.phase).toBe("idle");
	});
});
