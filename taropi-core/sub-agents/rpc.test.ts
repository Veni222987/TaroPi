import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { JsonLineDecoder, RpcChild } from "./rpc.ts";

class FakeChild extends EventEmitter {
	readonly stdin: Writable;
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly pid = 4321;
	written = "";
	readonly kill = vi.fn((signal?: string) => {
		if (signal === "SIGTERM" || signal === "SIGKILL") this.emit("exit", null, signal);
		return true;
	});

	constructor() {
		super();
		this.stdin = new Writable({
			write: (chunk, _encoding, callback) => {
				this.written += chunk.toString();
				callback();
			},
		});
	}
}

function setup() {
	const child = new FakeChild();
	const rpc = new RpcChild({ command: "pi", args: ["--mode", "rpc"], cwd: "/tmp", env: {}, spawnFn: (() => child) as never });
	rpc.start();
	return { child, rpc };
}

describe("RPC JSONL 协议", () => {
	it("只按 LF 切帧，支持半行、CRLF、U+2028 和损坏行", () => {
		const decoder = new JsonLineDecoder();
		expect(decoder.push('{"a":')).toEqual([]);
		expect(decoder.push('"x\u2028y"}\r\n{"b":2}\nnot-json\n{"c":3}')).toEqual([{ a: "x\u2028y" }, { b: 2 }]);
		expect(decoder.push("\n")).toEqual([{ c: 3 }]);
		expect(decoder.push('{"d":4}')).toEqual([]);
		expect(decoder.flush()).toEqual([{ d: 4 }]);
	});

	it("按 id 关联命令响应并转发会话事件，异常退出拒绝等待中的命令", async () => {
		const { child, rpc } = setup();
		const events: unknown[] = [];
		const exits: unknown[] = [];
		rpc.onEvent((record) => events.push(record));
		rpc.onExit((info) => exits.push(info));

		const pending = rpc.prompt("你好");
		const command = JSON.parse(child.written.trim());
		expect(command).toMatchObject({ type: "prompt", message: "你好" });
		const response = `${JSON.stringify({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } })}\n`;
		child.stdout.write(response.slice(0, 8));
		child.stdout.write(response.slice(8));
		await expect(pending).resolves.toEqual({ disposition: "started" });

		child.stdout.write('{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"甲\u2028乙"}}\n');
		expect(events).toEqual([{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "甲\u2028乙" } }]);

		const waiting = rpc.getMessages();
		child.stderr.write("启动失败");
		child.emit("exit", 1, null);
		await expect(waiting).rejects.toThrow("启动失败");
		expect(exits).toEqual([expect.objectContaining({ code: 1, stderr: "启动失败" })]);
		expect(rpc.isExited).toBe(true);
	});

	it("响应扩展 UI 与终止时先关闭 stdin，超时再发信号", async () => {
		const { child, rpc } = setup();
		rpc.respondExtensionUi("ui-1", { value: "允许" });
		expect(JSON.parse(child.written.trim())).toEqual({ type: "extension_ui_response", id: "ui-1", value: "允许" });
		child.stdin.on("finish", () => child.emit("exit", 0, null));
		await rpc.terminate(100);
		expect(child.kill).not.toHaveBeenCalled();
	});
});
