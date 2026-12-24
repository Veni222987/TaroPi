import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createEventBus, CURRENT_SESSION_VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HUD_EVENTS } from "taropi-hud/protocol";
import { hudTheme } from "taropi-hud/theme";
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
			{ deliverAs: "followUp", triggerTurn: true },
		);
		expect(manager.getActiveRuns()).toHaveLength(1);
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

	it("构造子会话提示包含计划与目录边界，提取最后助手文本", () => {
		const assignments = [assignment("后端", "/repo/backend", "实现接口"), assignment("前端", "/repo/frontend", "实现页面")];
		const prompt = buildChildInitialPrompt(assignments[0]!, "计划正文", assignments);
		expect(prompt).toContain("工作目录：/repo/backend");
		expect(prompt).toContain("其他子会话目录：「前端」/repo/frontend");
		expect(prompt).toContain("实现接口");
		expect(extractLastAssistantText([{ role: "assistant", content: [{ type: "text", text: "旧" }] }, { role: "user", content: "问" }, { role: "assistant", content: [{ type: "text", text: "新" }] }])).toBe("新");
	});
});
