import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createEventBus, type CompactOptions, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type InputEvent, type SessionEntry, type SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as configModule from "./config.ts";
import * as fileModule from "./file.ts";
import { findActivePlan } from "./file.ts";
import registerPlan from "./index.ts";
import * as editorModule from "./editor.ts";
import { switchPlanModel } from "./runtime.ts";
import { generatePlanTitle } from "./title.ts";
import { PlanWorkflow } from "./workflow.ts";

vi.mock("./title.ts", () => ({ generatePlanTitle: vi.fn() }));
vi.mock("./runtime.ts", () => ({ switchPlanModel: vi.fn(async () => undefined) }));
const directories: string[] = [];
const PLAN = "目标：修复\nPlan:\n计划标题：测试\n1. 修改\n风险：无";
const originalLoad = configModule.loadPlanConfig;
beforeEach(() => {
	vi.spyOn(configModule, "loadPlanConfig").mockImplementation(() => originalLoad("/nonexistent-plan-config.json"));
	vi.mocked(generatePlanTitle).mockImplementation(async (task) => task);
});
afterEach(() => {
	vi.restoreAllMocks(); vi.useRealTimers();
	vi.mocked(switchPlanModel).mockReset(); vi.mocked(generatePlanTitle).mockReset();
	for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

interface SetupOptions {
	branch?: SessionEntry[];
	settings?: { compaction?: { enabled?: boolean; keepRecentTokens?: number } };
}

function testTurnEntries(turns: [string, string][]): SessionEntry[] {
	const entries: SessionEntry[] = [];
	let parentId: string | null = null;
	let sequence = 0;
	turns.forEach(([userText, assistantText]) => {
		const time = 1_700_000_000_000 + sequence++;
		const user = { type: "message", id: `user-${sequence}`, parentId, timestamp: new Date(time).toISOString(),
			message: { role: "user", content: [{ type: "text", text: userText }], timestamp: time } } as SessionMessageEntry;
		entries.push(user); parentId = user.id;
		const assistant = { type: "message", id: `assistant-${sequence}`, parentId, timestamp: new Date(time + 1).toISOString(),
			message: { role: "assistant", api: "anthropic-messages", provider: "test", model: "m", stopReason: "stop", timestamp: time + 1,
				content: [{ type: "text", text: assistantText }],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } } as SessionMessageEntry;
		entries.push(assistant); parentId = assistant.id;
	});
	return entries;
}

function setup(options: SetupOptions = {}) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "plan-workflow-")); directories.push(cwd);
	const api = { sendUserMessage: vi.fn(), sendMessage: vi.fn(), setModel: vi.fn(), setActiveTools: vi.fn(), appendEntry: vi.fn(),
		registerTool: vi.fn(), registerCommand: vi.fn(), registerMessageRenderer: vi.fn(), on: vi.fn(), events: createEventBus(),
		getSettings: vi.fn(() => options.settings as ReturnType<ExtensionAPI["getSettings"]>), getCommands: vi.fn<ExtensionAPI["getCommands"]>(() => []) };
	const pi = api as unknown as ExtensionAPI;
	const notify = vi.fn();
	const select = vi.fn<ExtensionContext["ui"]["select"]>(async () => "开始实施");
	const input = vi.fn(async () => "补充边界" as string | undefined);
	const compact = vi.fn<(options?: CompactOptions) => void>();
	const ctx = { cwd, mode: "rpc", hasUI: true, ui: { notify, select, input }, abort: vi.fn(),
		sessionManager: { getSessionId: () => "session-a", getHeader: () => null, getBranch: () => options.branch ?? [] }, compact, waitForIdle: vi.fn(async () => undefined),
		isIdle: () => true, hasPendingMessages: () => false,
	} as unknown as ExtensionCommandContext;
	const workflow = new PlanWorkflow(pi, vi.fn());
	workflow.restore(ctx);
	return { workflow, ctx, api, select, input, compact, notify, cwd };
}
async function drain(): Promise<void> { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }
const userInput = (text: string): InputEvent => ({ type: "input", source: "interactive", text });

describe("Plan 注册与三态流转", () => {
	it.each([false, true])("会话重建后活动 plan 终止，待启动：%s", async (pending) => {
		const f = setup(); await f.workflow.enter("重建前计划", f.ctx);
		if (pending) await f.workflow.dispatch({ action: "submit", text: PLAN }, f.ctx);
		const file = f.workflow.state.planFile!;
		const header = { type: "session", id: "session-a", timestamp: new Date(Date.parse(file.metadata.createdAt) + 1000).toISOString() };
		const ctx = { ...f.ctx, sessionManager: { ...f.ctx.sessionManager, getHeader: () => header } } as ExtensionCommandContext;
		f.workflow.restore(ctx);
		expect(f.workflow.state.phase).toBe("idle"); expect(findActivePlan(f.cwd, "session-a")).toBeUndefined();
		expect(fs.readFileSync(file.path, "utf8")).toContain('status: "exited"');
		expect(fs.readFileSync(file.path, "utf8")).toContain("pendingLaunch: false");
		expect(f.notify).toHaveBeenCalledWith(expect.stringContaining("活动 plan 已终止"), "info");
		f.workflow.restore(ctx); expect(f.workflow.state.phase).toBe("idle");
	});
	it("退出状态保存失败仍保持 idle，损坏时间不终止正常计划", async () => {
		const f = setup(); await f.workflow.enter("保留计划", f.ctx);
		const file = f.workflow.state.planFile!;
		const ctx = { ...f.ctx, sessionManager: { ...f.ctx.sessionManager, getHeader: () => ({ timestamp: "invalid" }) } } as ExtensionCommandContext;
		f.workflow.restore(ctx); expect(f.workflow.state.phase).toBe("planning");
		ctx.sessionManager.getHeader = () => ({ timestamp: new Date(Date.parse(file.metadata.createdAt) + 1000).toISOString() }) as ReturnType<ExtensionContext["sessionManager"]["getHeader"]>;
		vi.spyOn(fileModule, "savePlanFile").mockReturnValueOnce(false);
		f.workflow.restore(ctx); expect(f.workflow.state.phase).toBe("idle");
		expect(f.notify).toHaveBeenCalledWith(expect.stringContaining("保存失败"), "warning");
	});
	it("工具声明固定，只有 /plan 命令能进入，禁止上下文注入和会话存状态", () => {
		const { api } = setup(); registerPlan(api as unknown as ExtensionAPI);
		expect(api.registerCommand.mock.calls[0]?.[0]).toBe("plan");
		api.getCommands.mockReturnValue([{ name: "skill:developer", source: "skill", sourceInfo: { path: "/skills/SKILL.md", source: "local", scope: "user", origin: "top-level" } }]);
		expect(api.registerCommand.mock.calls[0]?.[1].getArgumentCompletions("/d")).toEqual([{ label: "/skill:developer", value: "/skill:developer " }]);
		expect(api.registerMessageRenderer.mock.calls.map(([name]) => name)).toEqual(["taropi-plan-phase"]);
		const tool = api.registerTool.mock.calls[0]?.[0];
		expect(tool).toMatchObject({ name: "plan", exposure: "model-only", executionMode: "sequential" });
		expect(tool.parameters.properties.action.enum).toEqual(["status", "submit", "complete", "exit"]);
		expect(api.on.mock.calls.map(([name]) => name)).toEqual(["session_shutdown", "tool_call", "input", "agent_settled", "session_compact_failed", "session_start", "session_shutdown"]);
		expect(api.appendEntry).not.toHaveBeenCalled(); expect(api.setActiveTools).not.toHaveBeenCalled();
	});
	it("缺任务保持 idle，未知 Skill 告警并保留原参数为普通任务", async () => {
		const { workflow, ctx, api, notify } = setup();
		await workflow.enter("/skill:developer", ctx);
		expect(workflow.state.phase).toBe("idle"); expect(generatePlanTitle).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("任务描述"), "info");
		await workflow.enter("/skill:missing 实施任务", ctx);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("按普通 /plan 继续"), "warning");
		expect(workflow.state).toMatchObject({ phase: "planning", task: "/skill:missing 实施任务" });
		expect(api.sendMessage.mock.calls[0]?.[0].content).not.toContain("<skill");
	});
	it.each([false, true])("恢复后补发实施消息，Skill 不可用时只发一次告警：%s", async (unloaded) => {
		const { workflow, ctx, api, notify, cwd } = setup();
		const file = path.join(cwd, "SKILL.md");
		fs.writeFileSync(file, "Skill 正文");
		api.getCommands.mockReturnValue([{ name: "skill:demo", source: "skill", sourceInfo: { path: file, source: "local", scope: "project", origin: "top-level" } }]);
		await workflow.enter("/skill:demo 实施任务", ctx);
		expect(generatePlanTitle).toHaveBeenCalledWith("实施任务", ctx, expect.anything(), expect.any(AbortSignal));
		await workflow.dispatch({ action: "submit", text: PLAN }, ctx);
		workflow.restore(ctx);
		expect(workflow.state).toMatchObject({ phase: "implementing", skill: "demo", pendingLaunch: true });
		expect(workflow.blockReason("write")).toContain("计划阶段禁止");
		if (unloaded) api.getCommands.mockReturnValue([]);
		const status = await workflow.dispatch({ action: "status" }, ctx);
		await workflow.input(userInput("继续"), ctx);
		const launch = api.sendMessage.mock.calls.at(-1)?.[0];
		expect(launch?.content).toContain("当前阶段：implementing");
		expect(status.text.includes("Skill 正文")).toBe(!unloaded);
		expect(launch?.content.includes("Skill 正文")).toBe(!unloaded);
		expect(notify.mock.calls.filter(([, level]) => level === "warning")).toHaveLength(unloaded ? 1 : 0);
		expect(workflow.state.pendingLaunch).toBe(false);
	});
	it("标题等待期间重复入口不发起第二次请求，submit 改名后实施和退出路径固定", async () => {
		const { workflow, ctx, api } = setup();
		let finish: ((title: string) => void) | undefined;
		vi.mocked(generatePlanTitle).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
		const pending = workflow.enter("原始任务\n所有细节", ctx); await drain();
		expect(workflow.state.phase).toBe("idle");
		await workflow.enter("第二个任务", ctx); expect(api.sendMessage).not.toHaveBeenCalled();
		finish!("短标题"); await pending;
		const file = workflow.state.planFile!;
		expect(path.basename(file.path)).toMatch(/^短标题-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}\.md$/);
		expect(file.metadata.task).toBe("原始任务\n所有细节");
		const originalPath = file.path;
		const result = await workflow.dispatch({ action: "submit", text: PLAN }, ctx);
		const renamed = workflow.state.planFile!.path;
		expect(renamed).not.toBe(originalPath); expect(path.basename(renamed)).toMatch(/^测试-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}\.md$/);
		expect(result.text).toContain(renamed); expect(fs.existsSync(originalPath)).toBe(false);
		await workflow.dispatch({ action: "exit" }, ctx);
		expect(fs.existsSync(renamed)).toBe(true);
	});
	it("每次 submit 同步标题和原创建分钟，确认框与工具结果都给出新路径，恢复不改名", async () => {
		vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 9, 22, 22, 55));
		const { workflow, ctx, select, cwd } = setup(); await workflow.enter("输出计划", ctx);
		const initial = workflow.state.planFile!.path;
		vi.setSystemTime(new Date(2026, 9, 23, 0, 12));
		select.mockResolvedValueOnce("补充内容");
		const first = await workflow.dispatch({ action: "submit", text: PLAN }, ctx);
		const pathA = workflow.state.planFile!.path;
		expect(path.basename(pathA)).toBe("测试-2026-10-22-22-55.md"); expect(first.text).toContain(pathA);
		expect(select.mock.calls.at(-1)?.[0]).toContain(pathA);
		const revised = PLAN.replace("计划标题：测试", "计划标题：更好的标题");
		select.mockResolvedValueOnce("暂不决定");
		const second = await workflow.dispatch({ action: "submit", text: revised }, ctx);
		const pathB = workflow.state.planFile!.path;
		expect(path.basename(pathB)).toBe("更好的标题-2026-10-22-22-55.md"); expect(second.text).toContain(pathB);
		expect(fs.existsSync(initial)).toBe(false); expect(fs.existsSync(pathA)).toBe(false);
		workflow.restore(ctx); expect(workflow.state.planFile!.path).toBe(pathB);
		expect(findActivePlan(cwd, "session-a")?.planText).toBe(revised);
		select.mockResolvedValueOnce("暂不决定"); await workflow.dispatch({ action: "submit", text: revised }, ctx);
		expect(workflow.state.planFile!.path).toBe(pathB);
		expect(fs.readdirSync(path.dirname(pathB))).toEqual([path.basename(pathB)]);
	});
	it("TUI 外部编辑器修改标题后同步正文、路径和实施提示，且不增加调整轮数", async () => {
		vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(2026, 9, 22, 22, 55));
		const { workflow, ctx, select, api, notify } = setup();
		Object.assign(ctx, { mode: "tui" });
		await workflow.enter("输出计划", ctx);
		const edited = PLAN.replace("计划标题：测试", "计划标题：编辑后的标题").replace("1. 修改", "1. 编辑后的步骤");
		select.mockResolvedValueOnce("使用编辑器打开").mockResolvedValueOnce("开始实施");
		const openEditor = vi.spyOn(editorModule, "openPlanInExternalEditor").mockResolvedValueOnce({ status: "updated", text: edited });
		const result = await workflow.dispatch({ action: "submit", text: PLAN }, ctx);
		const saved = workflow.state.planFile!;
		expect(path.basename(saved.path)).toBe("编辑后的标题-2026-10-22-22-55.md");
		expect(workflow.state).toMatchObject({ phase: "implementing", adjustmentRounds: 0, planText: edited.trim() });
		expect(fs.readFileSync(saved.path, "utf8")).toContain(edited.trim());
		expect(fs.readFileSync(saved.path, "utf8")).toContain("schema: 1");
		expect(result.text).toContain(saved.path);
		expect(select.mock.calls[1]?.[0]).toContain(saved.path);
		expect(notify).toHaveBeenCalledWith("计划内容已更新", "info");
		workflow.settled(ctx, false);
		const options = (ctx.compact as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { onComplete?: (result: unknown) => void } | undefined;
		options?.onComplete?.({ summary: "摘要", firstKeptEntryId: "entry", tokensBefore: 1 }); await drain();
		expect(api.sendMessage.mock.calls.at(-1)?.[0]).toMatchObject({ content: expect.stringContaining("1. 编辑后的步骤") });
		expect(openEditor).toHaveBeenCalledTimes(1);
	});
	it("外部编辑器清空或删掉步骤时保留原计划，会话切换后的过期编辑不污染新计划", async () => {
		const { workflow, ctx, select, notify } = setup(); await workflow.enter("旧任务", ctx);
		Object.assign(ctx, { mode: "tui" });
		const created = workflow.state.planFile!.path;
		select.mockResolvedValueOnce("使用编辑器打开").mockResolvedValueOnce("暂不决定");
		const openEditor = vi.spyOn(editorModule, "openPlanInExternalEditor").mockResolvedValueOnce({ status: "updated", text: "计划标题：坏掉了" });
		await workflow.dispatch({ action: "submit", text: PLAN }, ctx);
		const original = workflow.state.planFile!.path;
		expect(workflow.state).toMatchObject({ phase: "planning", planText: PLAN, adjustmentRounds: 0 });
		expect(path.basename(original)).toMatch(/^测试-/);
		expect(fs.existsSync(created)).toBe(false);
		expect(fs.readFileSync(original, "utf8")).toContain(PLAN);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("缺少编号步骤"), "warning");

		let release: ((value: { status: "updated"; text: string }) => void) | undefined;
		select.mockResolvedValueOnce("使用编辑器打开").mockResolvedValueOnce("暂不决定");
		openEditor.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
		const pending = workflow.dispatch({ action: "submit", text: PLAN }, ctx); await drain();
		const next = { ...ctx, sessionManager: { getSessionId: () => "session-b" }, abort: vi.fn() } as unknown as ExtensionCommandContext;
		workflow.restore(next); await workflow.enter("新任务", next);
		const state = structuredClone(workflow.state);
		release!({ status: "updated", text: "计划标题：过期\n1. 不该写入" }); await pending;
		expect(workflow.state).toEqual(state);
		expect(fs.readFileSync(state.planFile!.path, "utf8")).not.toContain("过期");
		expect(next.abort).not.toHaveBeenCalled();
	});
	it.each(["exists", "failed"] as const)("submit 改名 %s 仍可确认，告警并保留旧路径", async (result) => {
		const { workflow, ctx, notify, select } = setup(); await workflow.enter("任务", ctx);
		const original = workflow.state.planFile!.path;
		vi.spyOn(fileModule, "renamePlanFile").mockReturnValueOnce(result);
		const response = await workflow.dispatch({ action: "submit", text: PLAN }, ctx);
		expect(workflow.state.phase).toBe("implementing"); expect(workflow.state.planFile!.path).toBe(original);
		expect(response.text).toContain(original); expect(select.mock.calls.at(-1)?.[0]).toContain(original);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining(result === "exists" ? "已存在" : "改名失败"), "warning");
	});
	it("正文保存失败时不改名，保留原路径和旧磁盘正文", async () => {
		const { workflow, ctx, select } = setup(); await workflow.enter("任务", ctx);
		const original = workflow.state.planFile!.path; const before = fs.readFileSync(original, "utf8");
		vi.spyOn(fileModule, "savePlanFile").mockReturnValueOnce(false);
		const rename = vi.spyOn(fileModule, "renamePlanFile"); select.mockResolvedValueOnce("暂不决定");
		await workflow.dispatch({ action: "submit", text: PLAN }, ctx);
		expect(rename).not.toHaveBeenCalled(); expect(workflow.state.planFile!.path).toBe(original);
		expect(fs.readFileSync(original, "utf8")).toBe(before);
	});
	it("等待 idle 期间也锁住入口，用户新输入可取消创建", async () => {
		const { workflow, ctx, api } = setup();
		let ready: (() => void) | undefined;
		vi.mocked(ctx.waitForIdle).mockImplementationOnce(() => new Promise((resolve) => { ready = resolve; }));
		const pending = workflow.enter("任务", ctx);
		await workflow.enter("任务二", ctx);
		await workflow.input(userInput("先处理别的事情"), ctx);
		ready!(); await pending; expect(workflow.state.phase).toBe("idle");
		expect(api.sendMessage).not.toHaveBeenCalled();
	});
	it("会话切换使标题请求失效，旧结果不得创建文件或解锁新请求", async () => {
		const { workflow, ctx, api, cwd } = setup();
		let finish: ((title: string) => void) | undefined;
		vi.mocked(generatePlanTitle).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
		const pending = workflow.enter("旧任务", ctx); await drain();
		const next = { ...ctx, sessionManager: { getSessionId: () => "session-b" } } as ExtensionCommandContext;
		workflow.restore(next);
		let finishNext: ((title: string) => void) | undefined;
		vi.mocked(generatePlanTitle).mockImplementationOnce(() => new Promise((resolve) => { finishNext = resolve; }));
		const nextPending = workflow.enter("新任务", next); await drain();
		finish!("过期标题"); await pending;
		await workflow.enter("额外任务", next);
		expect(generatePlanTitle).toHaveBeenCalledTimes(2);
		finishNext!("新标题"); await nextPending;
		expect(findActivePlan(cwd, "session-a")).toBeUndefined();
		expect(workflow.state.planFile?.metadata.sessionId).toBe("session-b");
		expect(api.sendMessage).toHaveBeenCalledTimes(1);
		expect(fs.readdirSync(path.dirname(workflow.state.planFile!.path))).toHaveLength(1);
	});
	it.each(["exists", "failed"] as const)("首次发布 %s 时保持 idle，不切模型或发送规划消息", async (result) => {
		const { workflow, ctx, api, notify } = setup();
		vi.spyOn(fileModule, "publishPlanFile").mockReturnValueOnce(result);
		await workflow.enter("任务", ctx);
		expect(workflow.state.phase).toBe("idle"); expect(workflow.state.planFile).toBeUndefined();
		expect(api.sendMessage).not.toHaveBeenCalled(); expect(switchPlanModel).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining(result === "exists" ? "同一分钟" : "创建失败"), "warning");
	});
	it("标题取消保持 idle，已完成或退出的同分钟文件也拒绝覆盖", async () => {
		vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 9, 21, 23, 30));
		const { workflow, ctx, api, notify } = setup();
		vi.mocked(generatePlanTitle).mockResolvedValueOnce(undefined);
		await workflow.enter("任务", ctx); expect(workflow.state.phase).toBe("idle");
		expect(api.sendMessage).not.toHaveBeenCalled();
		await workflow.enter("任务", ctx);
		const file = workflow.state.planFile!.path;
		await workflow.dispatch({ action: "exit" }, ctx);
		const before = fs.readFileSync(file, "utf8");
		await workflow.enter("任务", ctx);
		expect(workflow.state.phase).toBe("idle"); expect(api.sendMessage).toHaveBeenCalledTimes(1);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("同一分钟"), "warning");
	});
	it("idle 的流转请求失败，入口立刻持久化，重复入口不重发提示", async () => {
		const { workflow, ctx, api, compact, cwd } = setup();
		for (const action of ["submit", "complete", "exit"] as const) await expect(workflow.dispatch({ action, text: PLAN }, ctx)).rejects.toThrow("只有用户执行 /plan");
		await workflow.enter("", ctx); expect(workflow.state.phase).toBe("idle");
		await workflow.enter("任务", ctx); await workflow.enter("重复任务", ctx);
		expect(api.sendMessage).toHaveBeenCalledTimes(1);
		expect(api.sendUserMessage).not.toHaveBeenCalled();
		expect(api.sendMessage.mock.calls[0]?.[0]).toMatchObject({ customType: "taropi-plan-phase", display: true, details: { input: "/plan 任务" } });
		expect(compact).not.toHaveBeenCalled();
		expect(findActivePlan(cwd, "session-a")?.file.metadata.status).toBe("planning");
		expect(workflow.blockReason("write")).toContain("仅可读");
		expect(workflow.blockReason("edit")).toBeDefined(); expect(workflow.blockReason("bash")).toBeUndefined();
	});
	it("确认后的同批写工具仍阻止，compact 之后只发一次实施提示", async () => {
		const { workflow, ctx, compact, api, cwd } = setup(); await workflow.enter("任务", ctx);
		await expect(workflow.dispatch({ action: "submit", text: "无编号" }, ctx)).rejects.toThrow("编号");
		expect(await workflow.dispatch({ action: "submit", text: PLAN }, ctx)).toMatchObject({ terminate: true });
		expect(workflow.blockReason("write")).toBeDefined();
		workflow.settled(ctx, false); workflow.settled(ctx, false);
		expect(compact).toHaveBeenCalledTimes(1);
		compact.mock.calls[0]?.[0]?.onComplete?.({ summary: "摘要", firstKeptEntryId: "entry", tokensBefore: 1 }); await drain();
		expect(api.sendUserMessage).not.toHaveBeenCalled();
		expect(api.sendMessage).toHaveBeenCalledTimes(2);
		expect(api.sendMessage.mock.calls[1]?.[1]).toMatchObject({ deliverAs: "followUp", triggerTurn: true });
		expect(api.sendMessage.mock.calls[1]?.[0]).toMatchObject({ display: true, details: { status: "🧭 plan 已进入实施阶段" } });
		expect(workflow.blockReason("write")).toBeUndefined();
		expect(findActivePlan(cwd, "session-a")?.file.metadata.pendingLaunch).toBe(false);
		await expect(workflow.dispatch({ action: "complete" }, ctx)).rejects.toThrow("摘要");
		const result = await workflow.dispatch({ action: "complete", text: "结果、验证、风险" }, ctx);
		expect(result.text).toContain("非 plan"); expect(workflow.state.phase).toBe("idle");
		expect(findActivePlan(cwd, "session-a")).toBeUndefined();
		expect(vi.mocked(switchPlanModel).mock.calls.map((call) => call[2])).toEqual(["Au", "Ag"]);
	});
	it("补充、Esc 和 abort 不结束计划，自然语言工具退出保留历史", async () => {
		const { workflow, ctx, select, cwd } = setup(); await workflow.enter("任务", ctx);
		select.mockResolvedValueOnce("补充内容");
		expect(await workflow.dispatch({ action: "submit", text: PLAN }, ctx)).toMatchObject({ text: expect.stringContaining("主输入框"), terminate: true });
		expect(ctx.ui.input).not.toHaveBeenCalled(); expect(ctx.abort).toHaveBeenCalledTimes(1);
		expect(workflow.state.adjustmentRounds).toBe(1);
		select.mockResolvedValueOnce(undefined);
		expect(await workflow.dispatch({ action: "submit", text: PLAN }, ctx)).toMatchObject({ terminate: true });
		workflow.settled(ctx, true); expect(workflow.state.phase).toBe("planning");
		expect(await workflow.input(userInput("继续"), ctx)).toBeUndefined();
		const file = workflow.state.planFile!.path;
		await workflow.dispatch({ action: "exit" }, ctx);
		expect(fs.readFileSync(file, "utf8")).toContain('status: "exited"');
		expect(findActivePlan(cwd, "session-a")).toBeUndefined();
	});
	it.each([undefined, "暂不决定"])("取消 %s 是正常结果，保留正文与策略，恢复后等待原样输入", async (choice) => {
		const { workflow, ctx, select, compact, api, cwd } = setup(); await workflow.enter("任务", ctx);
		select.mockResolvedValueOnce(choice);
		expect(await workflow.dispatch({ action: "submit", text: PLAN }, ctx)).toMatchObject({ terminate: true, text: expect.stringContaining("仍在计划中") });
		expect(workflow.state).toMatchObject({ phase: "planning", pendingLaunch: false, adjustmentRounds: 0, planText: PLAN });
		expect(findActivePlan(cwd, "session-a")).toMatchObject({ planText: PLAN, file: { metadata: { status: "planning", adjustmentRounds: 0 } } });
		expect(workflow.blockReason("write")).toBeDefined(); expect(ctx.abort).toHaveBeenCalledTimes(1);
		workflow.settled(ctx, true); workflow.restore(ctx); workflow.settled(ctx, false);
		expect(await workflow.input({ ...userInput("新的补充"), images: [{ type: "image", data: "a", mimeType: "image/png" }] }, ctx)).toBeUndefined();
		expect(api.sendMessage).toHaveBeenCalledTimes(1); expect(compact).not.toHaveBeenCalled();
		expect(vi.mocked(switchPlanModel).mock.calls.map((call) => call[2])).toEqual(["Au"]);
	});
	it("已取消操作和确认中断不抛异常，即使 UI 同时返回实施也不启动", async () => {
		const { workflow, ctx, select, compact } = setup(); await workflow.enter("任务", ctx);
		const controller = new AbortController(); controller.abort();
		expect(await workflow.dispatch({ action: "submit", text: PLAN }, ctx, controller.signal)).toMatchObject({ terminate: true });
		expect(select).not.toHaveBeenCalled(); expect(workflow.state.planText).toBe("");
		for (const choice of ["开始实施", "补充内容", undefined]) {
			const current = new AbortController();
			select.mockImplementationOnce(async () => { current.abort(); return choice; });
			expect(await workflow.dispatch({ action: "submit", text: PLAN }, ctx, current.signal)).toMatchObject({ terminate: true, text: expect.stringContaining("确认已取消") });
		}
		workflow.settled(ctx, true);
		expect(workflow.state).toMatchObject({ phase: "planning", pendingLaunch: false, adjustmentRounds: 0 });
		expect(compact).not.toHaveBeenCalled();
	});
	it("真正的 UI 错误独立报告，检查点仍可继续", async () => {
		const { workflow, ctx, select, cwd } = setup(); await workflow.enter("任务", ctx);
		select.mockRejectedValueOnce(new Error("UI 连接失效"));
		await expect(workflow.dispatch({ action: "submit", text: PLAN }, ctx)).rejects.toThrow("UI 连接失效");
		expect(ctx.abort).not.toHaveBeenCalled();
		expect(findActivePlan(cwd, "session-a")).toMatchObject({ planText: PLAN, file: { metadata: { status: "planning" } } });
	});
	it("恢复 pendingLaunch 不自动续跑，下次输入补发规则并保留图片", async () => {
		const { workflow, ctx, compact, api } = setup(); await workflow.enter("任务", ctx);
		await workflow.dispatch({ action: "submit", text: PLAN }, ctx);
		workflow.invalidate(); workflow.restore(ctx); workflow.settled(ctx, false);
		expect(compact).not.toHaveBeenCalled();
		expect(api.sendMessage).toHaveBeenCalledTimes(1);
		expect(await workflow.input({ type: "input", source: "extension", text: "其他扩展自动续跑" }, ctx)).toBeUndefined();
		expect(workflow.state.pendingLaunch).toBe(true);
		const event = { ...userInput("继续"), images: [{ type: "image" as const, data: "a", mimeType: "image/png" }] };
		expect(await workflow.input(event, ctx)).toBeUndefined();
		expect(workflow.state.pendingLaunch).toBe(false);
		expect(api.sendMessage).toHaveBeenCalledTimes(2);
		expect(api.sendMessage.mock.calls[1]?.[0]).toMatchObject({ display: true, content: expect.stringContaining(PLAN), details: { status: "🧭 plan 已进入实施阶段" } });
		expect(api.sendMessage.mock.calls[1]?.[1]).toMatchObject({ triggerTurn: false });
		expect(await workflow.input(userInput("再继续"), ctx)).toBeUndefined();
		expect(api.sendMessage).toHaveBeenCalledTimes(2);
	});
	it("压缩失败可以降级启动，用户取消则保持 pendingLaunch", async () => {
		const { workflow, ctx, compact, api } = setup(); await workflow.enter("任务", ctx);
		await workflow.dispatch({ action: "submit", text: PLAN }, ctx); workflow.settled(ctx, false);
		workflow.compactFailed(true); compact.mock.calls[0]?.[0]?.onError?.(new Error("取消")); await drain();
		expect(api.sendMessage).toHaveBeenCalledTimes(1); expect(workflow.state.pendingLaunch).toBe(true);
		await workflow.input(userInput("继续"), ctx); expect(workflow.state.pendingLaunch).toBe(false);
	});
	it("非取消压缩失败告警后启动；启动前 complete 不能冒充完成", async () => {
		const { workflow, ctx, compact, api, notify } = setup(); await workflow.enter("任务", ctx);
		await workflow.dispatch({ action: "submit", text: PLAN }, ctx);
		await expect(workflow.dispatch({ action: "complete", text: "提前完成" }, ctx)).rejects.toThrow("已启动");
		workflow.settled(ctx, false); compact.mock.calls[0]?.[0]?.onError?.(new Error("provider 不可用")); await drain();
		expect(api.sendMessage).toHaveBeenCalledTimes(2);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("压缩失败"), "warning");
	});
	it("旧会话的压缩、模型切换及确认回调不能污染新会话", async () => {
		const { workflow, ctx, compact, api, select } = setup(); await workflow.enter("任务", ctx);
		let confirm: ((value: string) => void) | undefined;
		select.mockImplementationOnce(() => new Promise<string>((resolve) => { confirm = resolve; }));
		const pending = workflow.dispatch({ action: "submit", text: PLAN }, ctx);
		workflow.invalidate(); confirm?.("开始实施");
		expect(await pending).toMatchObject({ text: expect.stringContaining("确认已失效"), terminate: true });
		expect(ctx.abort).not.toHaveBeenCalled(); expect(workflow.state.phase).toBe("planning");
		await workflow.dispatch({ action: "submit", text: PLAN }, ctx); workflow.settled(ctx, false);
		workflow.invalidate(); compact.mock.calls[0]?.[0]?.onError?.(new Error("失败")); await drain();
		expect(api.sendMessage).toHaveBeenCalledTimes(1);
	});
	it("切到新会话后，旧确认结果不报失败、不修改或中断新计划", async () => {
		const { workflow, ctx, select } = setup(); await workflow.enter("旧任务", ctx);
		let decide: ((value: string | undefined) => void) | undefined;
		select.mockImplementationOnce(() => new Promise((resolve) => { decide = resolve; }));
		const pending = workflow.dispatch({ action: "submit", text: PLAN }, ctx);
		const next = { ...ctx, sessionManager: { getSessionId: () => "session-b" }, abort: vi.fn() } as unknown as ExtensionCommandContext;
		workflow.restore(next); await workflow.enter("新任务", next);
		const state = structuredClone(workflow.state);
		decide!("开始实施");
		expect(await pending).toMatchObject({ text: expect.stringContaining("确认已失效"), terminate: true });
		expect(workflow.state).toEqual(state);
		expect(ctx.abort).not.toHaveBeenCalled(); expect(next.abort).not.toHaveBeenCalled();
	});
	it("切模型期间退出后，旧回调不得发送实施消息", async () => {
		const { workflow, ctx, compact, api } = setup(); await workflow.enter("任务", ctx);
		await workflow.dispatch({ action: "submit", text: PLAN }, ctx);
		let switched: (() => void) | undefined;
		vi.mocked(switchPlanModel).mockImplementationOnce(() => new Promise<void>((resolve) => { switched = resolve; }));
		workflow.settled(ctx, false);
		compact.mock.calls[0]?.[0]?.onComplete?.({ summary: "摘要", firstKeptEntryId: "entry", tokensBefore: 1 });
		await workflow.dispatch({ action: "exit" }, ctx); switched?.(); await drain();
		expect(api.sendMessage).toHaveBeenCalledTimes(1);
		expect(workflow.state.phase).toBe("idle");
	});
	it("每阶段独立工具策略、无 UI、写入失败安全降级", async () => {
		const { workflow, ctx, notify } = setup();
		workflow.config.idle.blockedTools = ["bash"]; expect(workflow.blockReason("bash")).toContain("idle");
		await workflow.enter("任务", ctx);
		await expect(workflow.dispatch({ action: "submit", text: PLAN }, { ...ctx, hasUI: false } as ExtensionContext)).rejects.toThrow("没有确认 UI");
		fs.rmSync(path.dirname(workflow.state.planFile!.path), { recursive: true });
		fs.writeFileSync(path.dirname(workflow.state.planFile!.path), "占位");
		await workflow.dispatch({ action: "exit" }, ctx);
		expect(notify.mock.calls.some(([message]) => String(message).includes("未能持久化"))).toBe(true);
		expect(workflow.state.phase).toBe("idle");
	});
	it("短对话静默跳过前置压缩，仍用独立标题请求", async () => {
		const f = setup({ branch: testTurnEntries([["短讨论", "短回答"], ["补充", "好的"]]) });
		await f.workflow.enter("短任务", f.ctx);
		expect(f.compact).not.toHaveBeenCalled();
		expect(generatePlanTitle).toHaveBeenCalledTimes(1);
		expect(f.workflow.state.phase).toBe("planning");
	});
	it("前置压缩成功提取标题，跳过独立标题并在压缩后才切规划模型", async () => {
		const f = setup({ branch: testTurnEntries([["旧讨论", "旧回答"], ["最近计划讨论", "最近回答"]]), settings: { compaction: { keepRecentTokens: 1 } } });
		const pending = f.workflow.enter("整理计划", f.ctx); await drain();
		expect(f.compact).toHaveBeenCalledTimes(1);
		const options = f.compact.mock.calls[0]?.[0];
		expect(options?.customInstructions).toContain("整理计划");
		expect(options?.customInstructions).toContain("计划标题：");
		expect(generatePlanTitle).not.toHaveBeenCalled();
		expect(switchPlanModel).not.toHaveBeenCalled();
		expect(f.api.sendMessage).not.toHaveBeenCalled();
		options?.onComplete?.({ summary: "计划标题：压缩标题\n保留讨论", firstKeptEntryId: "entry", tokensBefore: 10 }); await pending;
		expect(f.workflow.state.phase).toBe("planning");
		expect(path.basename(f.workflow.state.planFile!.path)).toMatch(/^压缩标题-/);
		expect(generatePlanTitle).not.toHaveBeenCalled();
		expect(vi.mocked(switchPlanModel).mock.calls.map((call) => call[2])).toEqual(["Au"]);
		expect(f.api.sendMessage).toHaveBeenCalledTimes(1);
	});
	it("前置压缩摘要缺少标题时告警并回退独立标题概括", async () => {
		const f = setup({ branch: testTurnEntries([["旧讨论", "旧回答"], ["最近计划讨论", "最近回答"]]), settings: { compaction: { keepRecentTokens: 1 } } });
		const pending = f.workflow.enter("回退任务", f.ctx); await drain();
		f.compact.mock.calls[0]?.[0]?.onComplete?.({ summary: "没有标题的摘要", firstKeptEntryId: "entry", tokensBefore: 10 }); await pending;
		expect(f.notify).toHaveBeenCalledWith("压缩摘要未包含有效计划标题，回退独立标题概括", "warning");
		expect(generatePlanTitle).toHaveBeenCalledTimes(1);
		expect(f.workflow.state.phase).toBe("planning");
		expect(path.basename(f.workflow.state.planFile!.path)).toMatch(/^回退任务-/);
	});
	it("前置压缩取消或报错均中止进入 plan，保持 idle", async () => {
		for (const mode of ["cancelled", "failed"] as const) {
			const f = setup({ branch: testTurnEntries([["旧讨论", "旧回答"], ["最近计划讨论", "最近回答"]]), settings: { compaction: { keepRecentTokens: 1 } } });
			const pending = f.workflow.enter("中止任务", f.ctx); await drain();
			if (mode === "cancelled") f.workflow.compactFailed(true);
			f.compact.mock.calls[0]?.[0]?.onError?.(new Error(mode === "cancelled" ? "Compaction cancelled" : "provider 不可用")); await pending;
			expect(f.workflow.state.phase).toBe("idle");
			expect(findActivePlan(f.cwd, "session-a")).toBeUndefined();
			expect(switchPlanModel).not.toHaveBeenCalled();
			expect(f.api.sendMessage).not.toHaveBeenCalled();
			if (mode === "cancelled") expect(f.notify).toHaveBeenCalledWith("计划创建已取消，仍为非 plan 状态", "info");
			else expect(f.notify).toHaveBeenCalledWith("前置压缩失败，未进入 plan：provider 不可用", "warning");
		}
	});
	it("前置压缩期间新输入或会话切换使结果失效，迟到回调不创建文件也不切模型", async () => {
		for (const mode of ["input", "restore"] as const) {
			const f = setup({ branch: testTurnEntries([["旧讨论", "旧回答"], ["最近计划讨论", "最近回答"]]), settings: { compaction: { keepRecentTokens: 1 } } });
			const pending = f.workflow.enter("过期任务", f.ctx); await drain();
			if (mode === "input") await f.workflow.input(userInput("先处理别的"), f.ctx);
			else {
				const next = { ...f.ctx, sessionManager: { ...f.ctx.sessionManager, getSessionId: () => "session-b" } } as unknown as ExtensionCommandContext;
				f.workflow.restore(next);
			}
			f.compact.mock.calls[0]?.[0]?.onComplete?.({ summary: "计划标题：过期标题\n摘要", firstKeptEntryId: "entry", tokensBefore: 10 });
			await pending;
			expect(f.workflow.state.phase).toBe("idle");
			expect(findActivePlan(f.cwd, "session-a")).toBeUndefined();
			expect(findActivePlan(f.cwd, "session-b")).toBeUndefined();
			expect(switchPlanModel).not.toHaveBeenCalled();
			expect(f.api.sendMessage).not.toHaveBeenCalled();
			expect(f.ctx.abort).toHaveBeenCalledTimes(mode === "input" ? 1 : 0);
		}
	});
});
