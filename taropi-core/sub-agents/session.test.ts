import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forkChildSession } from "./session.ts";

let root: string;
let agentDir: string;
let parentCwd: string;
let childCwd: string;
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-session-"));
	agentDir = path.join(root, "agent");
	parentCwd = path.join(root, "main");
	childCwd = path.join(root, "worktree-b");
	fs.mkdirSync(parentCwd, { recursive: true });
	fs.mkdirSync(childCwd, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
});
afterEach(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	fs.rmSync(root, { recursive: true, force: true });
});

describe("原生 fork 子会话", () => {
	it("继承压缩后的父会话，写入父会话指针和名称，不修改主会话文件", () => {
		const parent = SessionManager.create(parentCwd);
		parent.appendMessage({ role: "user", content: [{ type: "text", text: "父会话历史" }], timestamp: 1 } as never);
		parent.appendCompaction("父会话压缩摘要", parent.getLeafId(), 100);
		const parentFile = parent.getSessionFile()!;
		const before = fs.readFileSync(parentFile, "utf8");

		const child = forkChildSession(parentFile, { name: "后端子会话", cwd: childCwd, task: "实现接口" });
		expect(child.sessionFile).not.toBe(parentFile);
		expect(path.dirname(child.sessionFile)).toContain("sessions");
		expect(fs.readFileSync(parentFile, "utf8")).toBe(before);

		const opened = SessionManager.open(child.sessionFile);
		expect(opened.getHeader()).toMatchObject({ cwd: childCwd, parentSession: parentFile });
		expect(opened.getSessionName()).toBe("后端子会话");
		const content = fs.readFileSync(child.sessionFile, "utf8");
		expect(content).toContain("父会话压缩摘要");
		expect(content).toContain("父会话历史");
	});

	it("父会话文件缺失或未保存时拒绝创建", () => {
		expect(() => forkChildSession(undefined, { name: "x", cwd: childCwd, task: "t" })).toThrow("尚未保存");
		expect(() => forkChildSession(path.join(root, "missing.jsonl"), { name: "x", cwd: childCwd, task: "t" })).toThrow("尚未保存");
	});
});
