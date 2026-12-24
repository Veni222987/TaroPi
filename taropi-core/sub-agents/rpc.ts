import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { RpcExtensionUiRequest, RpcResponseRecord, RpcSessionEvent } from "./types.ts";

export interface RpcChildOptions {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	spawnFn?: typeof spawn;
}

export interface RpcExitInfo {
	code: number | null;
	signal: NodeJS.Signals | null;
	stderr: string;
	error?: string;
}

interface RpcProcessLike {
	stdin: NodeJS.WritableStream | null;
	stdout: NodeJS.ReadableStream | null;
	stderr: NodeJS.ReadableStream | null;
	pid?: number;
	kill(signal?: NodeJS.Signals | number): boolean;
	on(event: string, listener: (...args: any[]) => void): unknown;
	once(event: string, listener: (...args: any[]) => void): unknown;
}

interface PendingRequest {
	command: string;
	resolve: (data: unknown) => void;
	reject: (error: Error) => void;
}

// JsonLineDecoder 只按 LF 切帧，避免 readline 把 U+2028/U+2029 误当记录边界。
export class JsonLineDecoder {
	private decoder = new StringDecoder("utf8");
	private buffer = "";

	push(chunk: string | Buffer): unknown[] {
		this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
		const records: unknown[] = [];
		for (;;) {
			const index = this.buffer.indexOf("\n");
			if (index < 0) break;
			let line = this.buffer.slice(0, index);
			this.buffer = this.buffer.slice(index + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line) continue;
			try {
				records.push(JSON.parse(line));
			} catch {
				// 单行损坏不阻断后续协议记录。
			}
		}
		return records;
	}

	flush(): unknown[] {
		const line = this.buffer + this.decoder.end();
		this.buffer = "";
		if (!line.trim()) return [];
		try {
			return [JSON.parse(line)];
		} catch {
			return [];
		}
	}
}

// RpcChild 管理一个 pi --mode rpc 子进程，按 id 关联命令响应并转发会话事件。
export class RpcChild {
	private readonly decoder = new JsonLineDecoder();
	private readonly pending = new Map<string, PendingRequest>();
	private readonly eventListeners = new Set<(record: RpcSessionEvent) => void>();
	private readonly exitListeners = new Set<(info: RpcExitInfo) => void>();
	private child?: RpcProcessLike;
	private sequence = 0;
	private exited = false;
	private stderrChunks: string[] = [];
	private exitInfo?: RpcExitInfo;
	private resolveExit?: (info: RpcExitInfo) => void;
	private readonly exitPromise: Promise<RpcExitInfo>;

	constructor(private readonly options: RpcChildOptions) {
		this.exitPromise = new Promise((resolve) => { this.resolveExit = resolve; });
	}

	get pid(): number | undefined {
		return this.child?.pid;
	}

	get isExited(): boolean {
		return this.exited;
	}

	get stderr(): string {
		return this.stderrChunks.join("").trim();
	}

	start(): this {
		if (this.child) return this;
		const spawnFn = (this.options.spawnFn ?? spawn) as unknown as (
			command: string, args: string[], options: Record<string, unknown>,
		) => RpcProcessLike;
		const child = spawnFn(this.options.command, this.options.args, {
			cwd: this.options.cwd, env: this.options.env, stdio: ["pipe", "pipe", "pipe"],
		});
		this.child = child;
		child.stdout?.on("data", (chunk: Buffer | string) => {
			for (const record of this.decoder.push(chunk)) this.handleRecord(record);
		});
		child.stderr?.on("data", (chunk: Buffer | string) => {
			// 只保留有限 stderr 供失败提示和诊断。
			if (this.stderrChunks.join("").length < 32_000) this.stderrChunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
		});
		child.on("error", (error: Error) => this.handleExit({ code: null, signal: null, stderr: this.stderr, error: error.message }));
		child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
			for (const record of this.decoder.flush()) this.handleRecord(record);
			this.handleExit({ code, signal, stderr: this.stderr });
		});
		return this;
	}

	onEvent(listener: (record: RpcSessionEvent) => void): () => void {
		this.eventListeners.add(listener);
		return () => this.eventListeners.delete(listener);
	}

	onExit(listener: (info: RpcExitInfo) => void): () => void {
		if (this.exitInfo) { listener(this.exitInfo); return () => undefined; }
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}

	sendCommand<T = unknown>(command: { type: string; [key: string]: unknown }): Promise<T> {
		if (this.exited || !this.child) return Promise.reject(new Error("RPC 子进程已退出"));
		const id = `taropi-${++this.sequence}`;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { command: command.type, resolve: resolve as (value: unknown) => void, reject });
			try {
				this.writeRecord({ ...command, id });
			} catch (error) {
				this.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	prompt(message: string, image?: unknown): Promise<{ disposition: string }> {
		return this.sendCommand<{ disposition: string }>({ type: "prompt", message, ...(image === undefined ? {} : { images: image }) });
	}

	steer(message: string): Promise<{ disposition: string }> {
		return this.sendCommand<{ disposition: string }>({ type: "steer", message });
	}

	async abort(): Promise<void> {
		await this.sendCommand({ type: "abort" });
	}

	async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
		return this.sendCommand({ type: "clear_queue" });
	}

	async getMessages(): Promise<unknown[]> {
		const data = await this.sendCommand<{ messages?: unknown[] }>({ type: "get_messages" });
		return Array.isArray(data?.messages) ? data.messages : [];
	}

	async getState(): Promise<Record<string, unknown>> {
		return this.sendCommand<Record<string, unknown>>({ type: "get_state" });
	}

	respondExtensionUi(id: string, response: Record<string, unknown>): void {
		if (this.exited || !this.child) return;
		try {
			this.writeRecord({ type: "extension_ui_response", id, ...response });
		} catch {
			// 子进程可能刚好退出，响应失败无需再次报错。
		}
	}

	// terminate 先关闭 stdin 请求有序退出，超时再 SIGTERM/SIGKILL。
	async terminate(graceMs = 5_000): Promise<void> {
		if (!this.child || this.exited) return this.exitPromise.then(() => undefined);
		try {
			this.child.stdin?.end();
		} catch {
			// 忽略已关闭的 stdin。
		}
		if (await this.waitExit(Math.floor(graceMs / 2) + 1)) return;
		try { this.child.kill("SIGTERM"); } catch { /* 已退出。 */ }
		if (await this.waitExit(2_000)) return;
		try { this.child.kill("SIGKILL"); } catch { /* 已退出。 */ }
		await this.waitExit(1_000);
	}

	waitExit(timeoutMs: number): Promise<boolean> {
		if (this.exited) return Promise.resolve(true);
		return Promise.race([
			this.exitPromise.then(() => true),
			new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => resolve(false), timeoutMs);
				timer.unref?.();
			}),
		]);
	}

	private writeRecord(record: Record<string, unknown>): void {
		const stdin = this.child?.stdin;
		if (!stdin) throw new Error("RPC 子进程 stdin 不可用");
		stdin.write(`${JSON.stringify(record)}\n`);
	}

	private handleRecord(raw: unknown): void {
		if (typeof raw !== "object" || raw === null) return;
		const record = raw as Record<string, unknown>;
		if (record.type === "response") {
			const response = record as unknown as RpcResponseRecord;
			const id = typeof response.id === "string" ? response.id : undefined;
			const pending = id ? this.pending.get(id) : undefined;
			if (!pending) return;
			this.pending.delete(id!);
			if (response.success) pending.resolve(response.data);
			else pending.reject(new Error(response.error || `RPC ${pending.command} 失败`));
			return;
		}
		for (const listener of this.eventListeners) {
			try {
				listener(record as unknown as RpcSessionEvent);
			} catch {
				// 单个监听器错误不影响其他消费者。
			}
		}
	}

	private handleExit(info: RpcExitInfo): void {
		if (this.exited) return;
		this.exited = true;
		this.exitInfo = info;
		this.resolveExit?.(info);
		const error = new Error(info.error || info.stderr || `RPC 子进程退出（${info.code ?? info.signal ?? "未知"}）`);
		for (const pending of this.pending.values()) pending.reject(error);
		this.pending.clear();
		for (const listener of this.exitListeners) {
			try { listener(info); } catch { /* 忽略监听器错误。 */ }
		}
		this.exitListeners.clear();
	}
}

// resolvePiInvocation 优先使用独立 pi 入口，其次沿用当前运行的 CLI 脚本。
export function resolvePiInvocation(): { command: string; args: string[] } {
	const override = process.env.TAROPI_PI_BIN?.trim();
	if (override) return { command: override, args: [] };
	const script = process.argv[1];
	if (script && existsSync(script) && /(?:^|[\\/])(?:cli|pi)(?:\.js|\.mjs)?$/.test(script)) {
		return { command: process.execPath, args: [script] };
	}
	return { command: "pi", args: [] };
}

export interface PiRpcOptions {
	sessionFile: string;
	cwd: string;
	model?: string;
	env?: NodeJS.ProcessEnv;
}

export function createPiRpc(options: PiRpcOptions): RpcChild {
	const invocation = resolvePiInvocation();
	const args = [...invocation.args, "--session", options.sessionFile, "--mode", "rpc"];
	if (options.model) args.push("--model", options.model);
	return new RpcChild({
		command: invocation.command,
		args,
		cwd: options.cwd,
		env: { ...process.env, ...options.env, TAROPI_SUB_AGENT: "1" },
	});
}

export type { RpcExtensionUiRequest, RpcResponseRecord, RpcSessionEvent };
