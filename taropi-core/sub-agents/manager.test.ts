import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createEventBus, CURRENT_SESSION_VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HUD_EVENTS } from "taropi-hud/protocol";
import { hudTheme } from "taropi-hud/theme";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerSubAgentHud } from "./hud.ts";
import {
	buildChildInitialPrompt, extractLastAssistantText, SubAgentManager, SUB_AGENT_RESULT_MESSAGE,
	type ChildRpcClient, type SubAgentManagerDeps,
} from "./manager.ts";
import type { PiRpcOptions, RpcExitInfo } from "./rpc.ts";
import type { AgentAssignment, RpcSessionEvent } from "./types.ts";

class FakeClient implements ChildRpcClient {
	readonly pid = 999;
	isExited = false;
	readonly prompts: string[] = [];
	readonly steers: string[] = [];
	readonly responses: Array<{ id: string; response: Record<string, unknown> }> = [];
	messages: unknown[] = [];
	aborted = 0;
	terminated = 0;
	private eventListeners: Array<(record: RpcSessionEvent) => void> = [];
	private exitListeners: Array<(info: RpcExitInfo) => void> = [];

	start(): this { return this; }
	onEvent(listener: (record: RpcSessionEvent) => void): () => void {
		this.eventListeners.push(listener);
		return () => { this.eventListeners = this.eventListeners.filter((item) => item !== listener); };
	}
	onExit(listener: (info: RpcExitInfo) => void): () => void {
		this.exitListeners.push(listener);
		return () => { this.exitListeners = this.exitListeners.filter((item) => item !== listener); };
	}
	async prompt(message: string): Promise<{ disposition: string }> {
		this.prompts.push(message);
		return { disposition: "started" };
	}
	async steer(message: string): Promise<{ disposition: string }> {
		this.steers.push(message);
		return { disposition: "queued" };
	}
	async abort(): Promise<void> { this.aborted++; }
	async getMessages(): Promise<unknown[]> { return this.messages; }
	state: Record<string, unknown> = {};
	async getState(): Promise<Record<string, unknown>> { return this.state; }
	respondExtensionUi(id: string, response: Record<string, unknown>): void {
		this.responses.push({ id, response });
	}
	async terminate(): Promise<void> {
		this.terminated++;
		this.isExited = true;
		this.emitExit({ code: 0, signal: null, stderr: "" });
	}
	emitEvent(record: RpcSessionEvent): void {
		for (const listener of this.eventListeners) listener(record);
	}
	emitExit(info: RpcExitInfo): void {
		for (const listener of this.exitListeners) listener(info);
	}
}

let root: string;
let parentFile: string;
let manager: SubAgentManager;
let api: ExtensionAPI;
let ctx: ExtensionContext;
let clients: Array<{ options: PiRpcOptions; client: FakeClient }>;
let renderHud: () => void;
let sendMessage: ReturnType<typeof vi.fn>;
let forkCalls: Array<{ parent: string | undefined; assignment: AgentAssignment }>;

const assignment = (name: string, cwd: string, task = "完成任务"): AgentAssignment => ({ name, cwd, task });

function createApi(): ExtensionAPI {
	const events = createEventBus();
	sendMessage = vi.fn(async () => undefined);
	return {
		on: vi.fn(() => () => undefined),
		events,
		sendMessage,
		registerMessageRenderer: vi.fn(),
	} as unknown as ExtensionAPI;
}

function createCtx(sessionId = "parent-1"): ExtensionContext {
	return {
		mode: "tui", hasUI: true, cwd: root,
		sessionManager: { getSessionId: () => sessionId, getSessionFile: () => parentFile },
		ui: {
			notify: vi.fn(), select: vi.fn(async () => "允许"), confirm: vi.fn(async () => true),
			input: vi.fn(async () => "输入"), editor: vi.fn(async () => "编辑"),
		},
	} as unknown as ExtensionContext;
}

type TestHudProvider = {
	render: (state: { value: undefined; status: "idle" }, theme: typeof hudTheme, width: number) => string[];
};

function captureHudProviders(target: ExtensionAPI): Map<string, TestHudProvider> {
	const providers = new Map<string, TestHudProvider>();
	(target.events as unknown as { on: (event: string, listener: (value: { provider: { key: string } }) => void) => void }).on(HUD_EVENTS.register, (value) => {
		providers.set(value.provider.key, value.provider as unknown as TestHudProvider);
	});
	return providers;
}

function createManager(overrides: Partial<SubAgentManagerDeps> = {}): SubAgentManager {
	const deps: SubAgentManagerDeps = {
		forkSession: (parent, value) => {
			forkCalls.push({ parent, assignment: value });
			const file = path.join(root, `${value.name}-${forkCalls.length}.jsonl`);
			fs.writeFileSync(file, `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: `child-${forkCalls.length}`, timestamp: new Date().toISOString(), cwd: value.cwd, parentSession: parent })}\n`);
			return { sessionFile: file, sessionId: `child-${forkCalls.length}`, name: value.name };
		},
		createRpc: (options) => {
			const client = new FakeClient();
			clients.push({ options, client });
			return client;
		},
		ensureWorktree: async (value) => {
			if (value.name === "失败") throw new Error("worktree 创建失败");
		},
		...overrides,
	};
	return new SubAgentManager(deps);
}

async function drain(rounds = 6): Promise<void> {
	for (let i = 0; i < rounds; i++) await Promise.resolve();
}

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-manager-"));
	parentFile = path.join(root, "parent.jsonl");
	fs.writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "parent-1", timestamp: new Date().toISOString(), cwd: root })}\n`);
	clients = [];
	forkCalls = [];
	api = createApi();
	ctx = createCtx();
	manager = createManager();
	renderHud = vi.fn();
	manager.attach(api, renderHud);
	manager.bindContext(ctx);
});
afterEach(() => {
	vi.useRealTimers();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("子会话运行管理", () => {
	it("派发时原生 fork、命名、写首条消息，完成后终止进程并回传主会话", async () => {
		const runs = await manager.dispatch({
			assignments: [assignment("后端", path.join(root, "backend"), "实现接口"), assignment("前端", path.join(root, "frontend"))],
			parentSessionId: "parent-1", parentSessionFile: parentFile, parentCwd: root, planText: "计划正文\n1. 步骤", model: "provider/model",
		});
		expect(runs.map((run) => [run.name, run.status])).toEqual([["后端", "running"], ["前端", "running"]]);
		expect(forkCalls.map((call) => [call.parent, call.assignment.name])).toEqual([[parentFile, "后端"], [parentFile, "前端"]]);
		expect(clients).toHaveLength(2);
		expect(clients[0]!.options).toMatchObject({ cwd: path.join(root, "backend"), model: "provider/model" });
		expect(clients[0]!.client.prompts[0]).toContain("计划正文");
		expect(clients[0]!.client.prompts[0]).toContain("实现接口");
		expect(clients[0]!.client.prompts[0]).toContain("不要再派发子会话");
		expect(manager.getActiveRuns()).toHaveLength(2);
		expect(renderHud).toHaveBeenCalled();

		const client = clients[0]!.client;
		client.messages = [{ role: "assistant", content: [{ type: "text", text: "后端完成结果" }] }];
		client.emitEvent({ type: "agent_settled", aborted: false });
		await vi.waitFor(() => expect(manager.getRun(runs[0]!.id)?.status).toBe("completed"));
		expect(client.aborted).toBe(1);
		expect(client.terminated).toBe(1);
		expect(sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ customType: SUB_AGENT_RESULT_MESSAGE, content: expect.stringContaining("后端完成结果") }),
			{ triggerTurn: false },
		);
		expect(String(sendMessage.mock.calls[0]?.[0].content)).toContain("仍在运行：「前端」");
		expect(manager.getActiveRuns()).toHaveLength(1);

		const second = clients[1]!.client;
		second.messages = [{ role: "assistant", content: [{ type: "text", text: "前端完成结果" }] }];
		second.emitEvent({ type: "agent_settled", aborted: false });
		await vi.waitFor(() => expect(manager.getRun(runs[1]!.id)?.status).toBe("completed"));
		expect(sendMessage).toHaveBeenLastCalledWith(
			expect.objectContaining({ content: expect.stringContaining("全部子会话已结束，若仍在实施阶段，现在开始回归验证。") }),
			{ deliverAs: "followUp", triggerTurn: true },
		);
		expect(sendMessage.mock.calls.filter((call) => call[1]?.triggerTurn === true)).toHaveLength(1);
	});

	it("某项派发失败只标记该项，其余继续", async () => {
		const runs = await manager.dispatch({
			assignments: [assignment("失败", path.join(root, "bad")), assignment("正常", path.join(root, "ok"))],
			parentSessionId: "parent-1", parentSessionFile: parentFile, parentCwd: root, planText: "计划",
		});
		expect(runs[0]).toMatchObject({ name: "失败", status: "failed", error: "worktree 创建失败" });
		expect(runs[1]).toMatchObject({ name: "正常", status: "running" });
		expect(clients).toHaveLength(1);
		expect(manager.getActiveRuns()).toHaveLength(1);
	});

	it("主会话不在当前会话时暂存结果，回到主会话再回传", async () => {
		manager.unbindContext();
		const runs = await manager.dispatch({
			assignments: [assignment("后端", path.join(root, "backend"))],
			parentSessionId: "parent-1", parentSessionFile: parentFile, parentCwd: root, planText: "计划",
		});
		const client = clients[0]!.client;
		client.messages = [{ role: "assistant", content: [{ type: "text", text: "离线完成" }] }];
		client.emitEvent({ type: "agent_settled", aborted: false });
		await vi.waitFor(() => expect(manager.getRun(runs[0]!.id)?.status).toBe("completed"));
		expect(sendMessage).not.toHaveBeenCalled();
		manager.bindContext(ctx);
		expect(sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ content: expect.stringContaining("离线完成") }),
			{ deliverAs: "followUp", triggerTurn: true },
		);
	});

	it("两个子会话离线完成后补发，只有最后一条触发主会话", async () => {
		manager.unbindContext();
		const runs = await manager.dispatch({
			assignments: [assignment("后端", path.join(root, "backend")), assignment("前端", path.join(root, "frontend"))],
			parentSessionId: "parent-1", parentSessionFile: parentFile, parentCwd: root, planText: "计划",
		});
		for (const [index, text] of [[0, "后端离线"], [1, "前端离线"]] as const) {
			const client = clients[index]!.client;
			client.messages = [{ role: "assistant", content: [{ type: "text", text }] }];
			client.emitEvent({ type: "agent_settled", aborted: false });
			await vi.waitFor(() => expect(manager.getRun(runs[index]!.id)?.status).toBe("completed"));
		}
		expect(sendMessage).not.toHaveBeenCalled();
		manager.bindContext(ctx);
		expect(sendMessage).toHaveBeenCalledTimes(2);
		expect(sendMessage.mock.calls[0]?.[1]).toEqual({ triggerTurn: false });
		expect(String(sendMessage.mock.calls[0]?.[0].content)).toContain("后端离线");
		expect(sendMessage.mock.calls[1]?.[1]).toEqual({ deliverAs: "followUp", triggerTurn: true });
		expect(String(sendMessage.mock.calls[1]?.[0].content)).toContain("前端离线");
		expect(String(sendMessage.mock.calls[1]?.[0].content)).toContain("全部子会话已结束");
	});

	it("失败或中止作为最后一个结束时也会触发主会话", async () => {
		const runs = await manager.dispatch({
			assignments: [assignment("后端", path.join(root, "backend")), assignment("前端", path.join(root, "frontend"))],
			parentSessionId: "parent-1", parentSessionFile: parentFile, parentCwd: root, planText: "计划",
		});
		clients[0]!.client.emitExit({ code: 2, signal: null, stderr: "异常退出" });
		await vi.waitFor(() => expect(manager.getRun(runs[0]!.id)?.status).toBe("failed"));
		expect(sendMessage).toHaveBeenLastCalledWith(
			expect.objectContaining({ content: expect.stringContaining("仍在运行：「前端」") }),
			{ triggerTurn: false },
		);
		clients[1]!.client.emitEvent({ type: "agent_settled", aborted: true });
		await vi.waitFor(() => expect(manager.getRun(runs[1]!.id)?.status).toBe("interrupted"));
		expect(sendMessage).toHaveBeenLastCalledWith(
			expect.objectContaining({ content: expect.stringContaining("全部子会话已结束") }),
			{ deliverAs: "followUp", triggerTurn: true },
		);
	});

	it("子会话确认框串行转交当前界面，标题带名称，等待时状态为 waiting", async () => {
		const runs = await manager.dispatch({
			assignments: [assignment("后端", path.join(root, "backend"))],
			parentSessionId: "parent-1", parentSessionFile: parentFile, parentCwd: root, planText: "计划",
		});
		const client = clients[0]!.client;
		client.emitEvent({ type: "extension_ui_request", id: "ui-1", method: "select", title: "允许命令?", options: ["允许", "拒绝"] });
		await vi.waitFor(() => expect(ctx.ui.select).toHaveBeenCalledWith("[子会话 后端] 允许命令?", ["允许", "拒绝"]));
		expect(manager.getRun(runs[0]!.id)?.status).toBe("waiting");
		await vi.waitFor(() => expect(client.responses).toEqual([{ id: "ui-1", response: { value: "允许" } }]));
		expect(manager.getRun(runs[0]!.id)?.status).toBe("running");
		expect(manager.hasPendingDialog()).toBe(false);
	});

	it("运行中发送为 steer，结束后再发送重新拉起同一会话", async () => {
		const runs = await manager.dispatch({
			assignments: [assignment("后端", path.join(root, "backend"))],
			parentSessionId: "parent-1", parentSessionFile: parentFile, parentCwd: root, planText: "计划",
		});
		const first = clients[0]!.client;
		first.messages = [{ role: "assistant", content: [{ type: "text", text: "第一轮" }] }];
		await manager.sendInput(runs[0]!.id, "运行中补充");
		expect(first.steers).toEqual(["运行中补充"]);
		first.emitEvent({ type: "agent_settled", aborted: false });
		await vi.waitFor(() => expect(manager.getRun(runs[0]!.id)?.status).toBe("completed"));
		await manager.sendInput(runs[0]!.id, "继续下一轮");
		expect(clients).toHaveLength(2);
		expect(clients[1]!.options.sessionFile).toBe(runs[0]!.sessionFile);
		expect(clients[1]!.client.prompts).toEqual(["继续下一轮"]);
		expect(manager.getRun(runs[0]!.id)?.status).toBe("running");
	});

	it("停止会话、异常退出和 HUD 归零", async () => {
		const providers = new Map<string, { render: (state: { value: undefined; status: "idle" }, theme: typeof hudTheme, width: number) => string[] }>();
		(api.events as unknown as { on: (event: string, listener: (value: { provider: { key: string } }) => void) => void }).on(HUD_EVENTS.register, (value) => {
			providers.set(value.provider.key, value.provider as never);
		});
		const hudRender = registerSubAgentHud(api, manager);
		manager.setHudRender(hudRender);
		const runs = await manager.dispatch({
			assignments: [assignment("后端", path.join(root, "backend"))],
			parentSessionId: "parent-1", parentSessionFile: parentFile, parentCwd: root, planText: "计划",
		});
		const provider = providers.get("sub-agents")!;
		expect(provider.render({ value: undefined, status: "idle" }, hudTheme, 67).join("\n")).toContain("后端");
		await manager.stopForSession("parent-1");
		expect(manager.getRun(runs[0]!.id)?.status).toBe("interrupted");
		expect(provider.render({ value: undefined, status: "idle" }, hudTheme, 67)).toEqual([]);
		expect(sendMessage).not.toHaveBeenCalled();

		const crashed = await manager.dispatch({
			assignments: [assignment("崩溃", path.join(root, "crash"))],
			parentSessionId: "parent-1", parentSessionFile: parentFile, parentCwd: root, planText: "计划",
		});
		const client = clients.at(-1)!.client;
		client.emitExit({ code: 2, signal: null, stderr: "异常退出" });
		await vi.waitFor(() => expect(manager.getRun(crashed[0]!.id)?.status).toBe("failed"));
	});

	it("HUD 单行横向显示全部子会话，等待确认带后缀", async () => {
		const providers = captureHudProviders(api);
		const hudRender = registerSubAgentHud(api, manager);
		manager.setHudRender(hudRender);
		const runs = await manager.dispatch({
			assignments: [assignment("豪放派", root), assignment("婉约派", root), assignment("诙谐派", root), assignment("记录", root)],
			parentSessionId: "parent-1", parentSessionFile: parentFile, parentCwd: root, planText: "计划",
		});
		const render = (): string[] => providers.get("sub-agents")!.render({ value: undefined, status: "idle" }, hudTheme, 67);
		let lines = render();
		expect(lines).toHaveLength(1);
		expect(stripTerminalSequences(lines[0]!)).toMatch(/^SubAgent: 豪放派-\d+s \| 婉约派-\d+s \| 诙谐派-\d+s \| 记录-\d+s$/);

		vi.mocked(ctx.ui.select).mockImplementationOnce(() => new Promise<never>(() => undefined));
		clients[1]!.client.emitEvent({ type: "extension_ui_request", id: "ui-1", method: "select", title: "允许命令?", options: ["允许", "拒绝"] });
		await vi.waitFor(() => expect(manager.getRun(runs[1]!.id)?.status).toBe("waiting"));
		lines = render();
		expect(lines).toHaveLength(1);
		expect(stripTerminalSequences(lines[0]!)).toContain("婉约派-");
		expect(stripTerminalSequences(lines[0]!)).toContain("(待确认)");
		expect(lines[0]).toContain(hudTheme.PINK);
	});

	it("HUD 超宽时均匀截短名称并保留耗时", async () => {
		const providers = captureHudProviders(api);
		registerSubAgentHud(api, manager);
		await manager.dispatch({
			assignments: [assignment("一二三四五六七八九十一二三四五六七八九十", root), assignment("甲乙丙丁戊己庚辛壬癸甲乙丙丁戊己庚辛壬癸", root)],
			parentSessionId: "parent-1", parentSessionFile: parentFile, parentCwd: root, planText: "计划",
		});
		const line = providers.get("sub-agents")!.render({ value: undefined, status: "idle" }, hudTheme, 30)[0]!;
		expect(visibleWidth(line)).toBeLessThanOrEqual(30);
		const plain = stripTerminalSequences(line);
		expect(plain).toContain("…");
		expect(plain.match(/-\d+s/g)).toHaveLength(2);
		expect(plain).not.toContain("一二三四");
	});

	it("HUD 活跃期间每秒重绘，归零后停止", () => {
		vi.useFakeTimers();
		const testApi = createApi();
		const providers = captureHudProviders(testApi);
		let renders = 0;
		testApi.events.on(HUD_EVENTS.render, () => {
			renders++;
			for (const provider of providers.values()) provider.render({ value: undefined, status: "idle" }, hudTheme, 67);
		});
		const active = [{ id: "a", name: "后端", cwd: root, task: "任务", parentSessionId: "parent-1", status: "running", startedAt: Date.now() }];
		const stub = { getActiveRuns: () => active } as unknown as SubAgentManager;
		const hudRender = registerSubAgentHud(testApi, stub);
		hudRender();
		expect(renders).toBe(1);
		vi.advanceTimersByTime(1_000);
		expect(renders).toBe(2);
		vi.advanceTimersByTime(1_000);
		expect(renders).toBe(3);
		active.length = 0;
		vi.advanceTimersByTime(1_000);
		expect(renders).toBe(4);
		vi.advanceTimersByTime(5_000);
		expect(renders).toBe(4);
	});

	it("读取子会话思考等级：运行中走 RPC，结束后读会话文件，缺失回退 off", async () => {
		const runs = await manager.dispatch({
			assignments: [assignment("后端", path.join(root, "backend"))],
			parentSessionId: "parent-1", parentSessionFile: parentFile, parentCwd: root, planText: "计划",
		});
		const run = runs[0]!;
		const client = clients[0]!.client;
		client.state = { thinkingLevel: "high" };
		await expect(manager.getThinkingLevel(run.id)).resolves.toBe("high");

		client.state = {};
		fs.appendFileSync(run.sessionFile!, `${JSON.stringify({
			type: "thinking_level_change", id: "tl-1", parentId: null,
			timestamp: new Date().toISOString(), thinkingLevel: "medium",
		})}\n`);
		await expect(manager.getThinkingLevel(run.id)).resolves.toBe("medium");
		await expect(manager.getThinkingLevel("missing")).resolves.toBe("off");
	});

	it("构造子会话提示包含计划与目录边界，提取最后助手文本", () => {
		const assignments = [assignment("后端", "/repo/backend", "实现接口"), assignment("前端", "/repo/frontend", "实现页面")];
		const prompt = buildChildInitialPrompt(assignments[0]!, "计划正文", assignments);
		expect(prompt).toContain("工作目录：/repo/backend");
		expect(prompt).toContain("其他子会话分工：「前端」实现页面");
		expect(prompt).toContain("主会话不参与实现；你只验证自己的范围，整体回归由主会话完成。");
		expect(prompt).toContain("只修改你任务范围内的文件，不回滚、暂存或提交别人的改动，不跑全仓格式化");
		expect(prompt).toContain("实现接口");
		expect(extractLastAssistantText([{ role: "assistant", content: [{ type: "text", text: "旧" }] }, { role: "user", content: "问" }, { role: "assistant", content: [{ type: "text", text: "新" }] }])).toBe("新");
	});
});
