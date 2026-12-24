import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { SubAgentManager, SubAgentManagerEvent } from "./manager.ts";
import { openSubAgentView } from "./view.ts";

function fakeManager() {
	const listeners = new Set<(event: SubAgentManagerEvent) => void>();
	const manager = {
		getRun: vi.fn(() => ({ id: "run-1", name: "后端", cwd: "/repo/backend", task: "实现接口", parentSessionId: "p", status: "running", startedAt: Date.now() })),
		getMessages: vi.fn(async () => [
			{ role: "user", content: [{ type: "text", text: "子任务" }] },
			{ role: "assistant", content: [{ type: "text", text: "已有输出" }] },
		]),
		subscribe: vi.fn((listener: (event: SubAgentManagerEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); }),
		hasPendingDialog: vi.fn(() => false),
		sendInput: vi.fn(async () => undefined),
		abortRun: vi.fn(async () => undefined),
		emit: (event: SubAgentManagerEvent) => { for (const listener of listeners) listener(event); },
	};
	return manager;
}

const fakeTheme = new Proxy({} as Record<string, unknown>, {
	get: (_target, key) => {
		if (key === "fg" || key === "bold" || key === "italic") return (_color: string, text: string) => text;
		return undefined;
	},
});

describe("子会话实时视图", () => {
	it("非 TUI 模式只提示并返回主会话", async () => {
		const notify = vi.fn();
		const ctx = { mode: "rpc", hasUI: true, ui: { notify, custom: vi.fn() } } as unknown as ExtensionContext;
		expect(await openSubAgentView(ctx, fakeManager() as unknown as SubAgentManager, "run-1")).toBe("main");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("终端界面"), "info");
	});

	it("加载历史、接收实时事件、输入与切换键，关闭时释放订阅", async () => {
		const manager = fakeManager();
		let component: (ReturnType<Parameters<ExtensionContext["ui"]["custom"]>[0]> & { render(width: number): readonly string[]; handleInput(data: string): void; dispose?(): void }) | undefined;
		let result: string | undefined;
		const done = vi.fn((value: string) => { result = value; });
		const ctx = {
			mode: "tui", hasUI: true, ui: {
				notify: vi.fn(),
				custom: vi.fn(async (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: string) => void) => unknown) => {
					component = (await factory(
						{ terminal: { rows: 30 }, requestRender: vi.fn() },
						fakeTheme,
						{},
						done,
					)) as typeof component;
					return result;
				}),
			},
		} as unknown as ExtensionContext;
		const opening = openSubAgentView(ctx, manager as unknown as SubAgentManager, "run-1");
		await vi.waitFor(() => expect(component).toBeDefined());
		await vi.waitFor(() => expect(component!.render(80).join("\n")).toContain("已有输出"));
		expect(component!.render(80).join("\n")).toContain("后端");

		manager.emit({ type: "session_event", runId: "run-1", record: { type: "message_start", message: { role: "assistant", content: [] } } });
		manager.emit({ type: "session_event", runId: "other", record: { type: "message_start", message: { role: "assistant", content: [] } } });
		manager.emit({
			type: "session_event", runId: "run-1",
			record: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "实时输出" } },
		});
		manager.emit({ type: "session_event", runId: "run-1", record: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "完成输出" }] } } });
		expect(component!.render(80).join("\n")).toContain("完成输出");

		component!.handleInput("补充");
		component!.handleInput("\r");
		await vi.waitFor(() => expect(manager.sendInput).toHaveBeenCalledWith("run-1", "补充"));
		component!.handleInput("\x12");
		expect(result).toBe("picker");
		component!.dispose?.();
		expect(manager.subscribe).toHaveBeenCalledTimes(1);
		await opening;
	});
});
