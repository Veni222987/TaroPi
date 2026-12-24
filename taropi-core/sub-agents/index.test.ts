import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSubAgents } from "./index.ts";

vi.mock("./hud.ts", () => ({ registerSubAgentHud: vi.fn(() => vi.fn()) }));
const original = process.env.TAROPI_SUB_AGENT;
afterEach(() => {
	if (original === undefined) delete process.env.TAROPI_SUB_AGENT;
	else process.env.TAROPI_SUB_AGENT = original;
	vi.clearAllMocks();
});

function fakeApi() {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const api = {
		on: vi.fn((event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
			handlers.set(event, handler);
			return () => undefined;
		}),
		registerMessageRenderer: vi.fn(),
	};
	return { api: api as unknown as ExtensionAPI, handlers };
}

describe("子会话注册与会话守卫", () => {
	it("子会话进程不注册管理器", () => {
		process.env.TAROPI_SUB_AGENT = "1";
		const { api, handlers } = fakeApi();
		expect(registerSubAgents(api)).toBeUndefined();
		expect(handlers.size).toBe(0);
	});

	it("注册结果渲染、会话绑定和运行中子会话切换守卫", () => {
		delete process.env.TAROPI_SUB_AGENT;
		const { api, handlers } = fakeApi();
		const manager = registerSubAgents(api)!;
		expect(manager).toBeDefined();
		expect(api.registerMessageRenderer).toHaveBeenCalledWith("taropi-subagent-result", expect.any(Function));
		expect([...handlers.keys()].sort()).toEqual(["session_before_switch", "session_shutdown", "session_start"]);

		manager.isActiveSessionFile = vi.fn(() => true);
		const notify = vi.fn();
		const ctx = { ui: { notify } } as unknown as ExtensionContext;
		const result = handlers.get("session_before_switch")!({ type: "session_before_switch", reason: "resume", targetSessionFile: "/child.jsonl" }, ctx);
		expect(result).toEqual({ cancel: true });
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Ctrl+R"), "warning");
	});
});
