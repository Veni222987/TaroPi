import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearWebSearchConfigCache } from "../config.ts";
import { callExaMcp, exaProvider, hasExaApiKey } from "./exa.ts";

const mcp = vi.hoisted(() => ({ connect: vi.fn(), callTool: vi.fn(), close: vi.fn() }));
vi.mock("@modelcontextprotocol/client", () => ({
	Client: class { connect = mcp.connect; callTool = mcp.callTool; close = mcp.close; },
	StreamableHTTPClientTransport: class {},
}));

let tempDir: string;

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "taropi-exa-"));
	process.env.PI_CODING_AGENT_DIR = tempDir;
	clearWebSearchConfigCache();
	delete process.env.EXA_API_KEY;
});

afterEach(() => {
	delete process.env.PI_CODING_AGENT_DIR;
	delete process.env.EXA_API_KEY;
	fs.rmSync(tempDir, { recursive: true, force: true });
	clearWebSearchConfigCache();
	vi.restoreAllMocks();
});

describe("exaProvider", () => {
	it("始终可用（有 Key 走 API，无 Key 走 MCP）", () => {
		expect(exaProvider.isAvailable()).toBe(true);
	});

	it("hasExaApiKey 反映是否配置了独立密钥", () => {
		expect(hasExaApiKey()).toBe(false);
		process.env.EXA_API_KEY = "test-key";
		expect(hasExaApiKey()).toBe(true);
	});

	it("有 Key 时调用 /answer 接口", async () => {
		process.env.EXA_API_KEY = "test-key";
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ answer: "the answer", citations: [{ title: "Src", url: "https://x.com" }] }), { status: 200 }));
		const result = await exaProvider.search("q", {});
		expect(result?.answer).toBe("the answer");
		expect(String(fetchSpy.mock.calls[0][0])).toContain("/answer");
	});

	it("includeContent 时调用 /search 接口", async () => {
		process.env.EXA_API_KEY = "test-key";
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ results: [{ title: "Src", url: "https://x.com", text: "full text", highlights: ["hl"] }] }), { status: 200 }));
		const result = await exaProvider.search("q", { includeContent: true });
		expect(result?.inlineContent?.[0].content).toBe("full text");
		expect(String(fetchSpy.mock.calls[0][0])).toContain("/search");
	});
});

describe("exaProvider（无 Key，直连托管 MCP）", () => {
	beforeEach(() => {
		mcp.connect.mockReset().mockResolvedValue(undefined);
		mcp.callTool.mockReset();
		mcp.close.mockReset().mockResolvedValue(undefined);
	});

	it("解析托管 MCP 的搜索结果并关闭连接", async () => {
		mcp.callTool.mockResolvedValue({ content: [{ type: "text", text: "Title: T\nURL: https://mcp.example.com\nHighlights:\nsome content" }] });
		const result = await exaProvider.search("q", {});
		expect(result?.results[0].url).toBe("https://mcp.example.com");
		expect(mcp.callTool).toHaveBeenCalledWith(expect.objectContaining({ name: "web_search_exa" }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
		expect(mcp.close).toHaveBeenCalledOnce();
	});

	it.each([
		[{ content: [] }, "empty response"],
		[{ isError: true, content: [{ type: "text", text: "rate limited" }] }, "rate limited"],
	])("拒绝无效响应并关闭连接", async (response, message) => {
		mcp.callTool.mockResolvedValue(response);
		await expect(callExaMcp("search", {})).rejects.toThrow(message);
		expect(mcp.close).toHaveBeenCalledOnce();
	});

	it("连接失败时仍清理，预先取消时不连接", async () => {
		mcp.connect.mockRejectedValue(new Error("offline"));
		await expect(callExaMcp("search", {})).rejects.toThrow("offline");
		expect(mcp.close).toHaveBeenCalledOnce();
		await expect(callExaMcp("search", {}, AbortSignal.abort())).rejects.toThrow();
		expect(mcp.connect).toHaveBeenCalledOnce();
	});
});
