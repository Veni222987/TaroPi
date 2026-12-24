import type { ExtensionAPI, MarkdownTransformer, MessageRenderer, ToolDefinition, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { RenderRegistry, wrapPiWithRegistry } from "./render-registry.ts";

function fakePi() {
	const calls = { tool: vi.fn(), renderer: vi.fn(), markdown: vi.fn(), message: vi.fn(), on: vi.fn(() => () => undefined) };
	const api = {
		registerTool: calls.tool,
		registerToolRenderer: calls.renderer,
		registerMarkdownTransformer: calls.markdown,
		registerMessageRenderer: calls.message,
		on: calls.on,
		sendMessage: vi.fn(),
	};
	return { api: api as unknown as ExtensionAPI, calls, raw: api };
}

describe("渲染注册表", () => {
	it("包装外层 API：原样转发调用并记录注册内容", () => {
		const { api, calls, raw } = fakePi();
		const registry = new RenderRegistry();
		const wrapped = wrapPiWithRegistry(api, registry);

		const tool = { name: "demo" } as ToolDefinition;
		wrapped.registerTool(tool);
		expect(calls.tool).toHaveBeenCalledExactlyOnceWith(tool);

		const resolver = vi.fn((_name: string, next: () => ToolRenderers | undefined) => next());
		wrapped.registerToolRenderer(resolver);
		expect(calls.renderer).toHaveBeenCalledExactlyOnceWith(resolver);

		const transformer: MarkdownTransformer = (markdown) => markdown;
		wrapped.registerMarkdownTransformer(transformer, { messageTypes: ["assistant"] });
		expect(calls.markdown).toHaveBeenCalledExactlyOnceWith(transformer, { messageTypes: ["assistant"] });

		const renderer: MessageRenderer = () => undefined;
		wrapped.registerMessageRenderer("custom-type", renderer);
		expect(calls.message).toHaveBeenCalledExactlyOnceWith("custom-type", renderer);
		expect(registry.getMessageRenderer("custom-type")).toBe(renderer);

		wrapped.on("session_start", () => undefined);
		expect(calls.on).toHaveBeenCalledTimes(1);
		expect(calls.on.mock.contexts[0]).toBe(raw);
	});

	it("按注册顺序解析工具渲染器，并以 TaroPi 定义或 Pi 内置定义兜底", () => {
		const { api } = fakePi();
		const registry = new RenderRegistry();
		const wrapped = wrapPiWithRegistry(api, registry);
		const ownRenderers: ToolRenderers = { renderCall: () => ({ render: () => ["own-call"], invalidate() {} }) };
		wrapped.registerTool({ name: "demo", ...ownRenderers } as unknown as ToolDefinition);
		const outer = vi.fn((name: string, next: () => ToolRenderers | undefined) => {
			const base = next();
			if (name !== "demo") return base;
			return { ...base, renderCall: () => ({ render: () => ["wrapped-call"], invalidate() {} }) };
		});
		wrapped.registerToolRenderer(outer);
		const resolved = registry.resolveToolRenderers("demo", "/tmp");
		expect(resolved?.renderCall).toBeDefined();
		expect(resolved?.renderCall!({}, {} as never, {} as never).render(20)).toEqual(["wrapped-call"]);
		expect(resolved?.renderResult).toBeUndefined();

		const builtIn = registry.resolveToolRenderers("read", "/tmp");
		expect(typeof builtIn?.renderCall).toBe("function");
		expect(registry.resolveToolRenderers("unknown-tool", "/tmp")).toBeUndefined();
	});

	it("Markdown 转换器按消息类型过滤", () => {
		const registry = new RenderRegistry();
		registry.addMarkdownTransformer((markdown) => `${markdown}!`);
		registry.addMarkdownTransformer((markdown) => `[summary]${markdown}`, { messageTypes: ["summary"] });
		const transformers = registry.getMarkdownTransformers();
		const context = (messageType: "user" | "assistant" | "summary") => ({ messageType, isStreaming: false, availableWidth: 80 });
		expect(transformers.map((fn) => fn("x", context("assistant"))).join("|")).toBe("x!|x");
		expect(transformers.map((fn) => fn("x", context("summary"))).join("|")).toBe("x|[summary]x");
	});
});
