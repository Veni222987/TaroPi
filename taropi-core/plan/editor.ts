import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

export type PlanEditorOutcome =
	| { status: "unchanged" | "updated"; text: string }
	| { status: "failed"; message: string }
	| { status: "cancelled" };

interface EditorTui {
	stop(): void;
	start(): void;
	requestRender(force?: boolean): void;
}

function runEditor(command: string, file: string): Promise<void> {
	const [editor, ...args] = command.split(" ");
	if (!editor) return Promise.reject(new Error("外部编辑器命令为空"));

	return new Promise((resolve, reject) => {
		const child = spawn(editor, [...args, file], {
			stdio: "inherit",
			shell: process.platform === "win32",
		});
		child.once("error", reject);
		child.once("close", (code, signal) => {
			if (code === 0) {
				resolve();
				return;
			}
			const reason = signal ? `信号 ${signal}` : `退出码 ${code ?? "未知"}`;
			reject(new Error(`外部编辑器异常退出（${reason}）`));
		});
	});
}

function fallbackEditorCommand(): string {
	return process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "nano");
}

// resolveExternalEditorCommand 解析与 Ctrl+G 一致的外部编辑器命令，设置读取失败时回退到环境变量或平台默认值。
export function resolveExternalEditorCommand(ctx: ExtensionContext): string {
	try {
		const trusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false;
		const command = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: trusted }).getExternalEditorCommand().trim();
		if (command) return command;
	} catch {
		// 设置文件损坏或不可读时，仍使用与 Ctrl+G 相同的环境变量回退。
	}
	return fallbackEditorCommand();
}

function normalizePlanText(value: string): string {
	return value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
}

async function editPlanText(tui: EditorTui, command: string, value: string): Promise<string> {
	const tempDir = mkdtempSync(join(tmpdir(), "taropi-plan-editor-"));
	const tempFile = join(tempDir, "plan.md");
	let tuiStopped = false;
	try {
		writeFileSync(tempFile, value, "utf8");
		tui.stop();
		tuiStopped = true;
		process.stdout.write(`正在启动外部编辑器：${command}\n编辑器关闭后将自动返回计划确认。\n`);
		await runEditor(command, tempFile);
		return readFileSync(tempFile, "utf8").replace(/\r?\n$/, "");
	} finally {
		try {
			rmSync(tempDir, { recursive: true, force: true });
		} catch {
			// 临时目录清理尽力而为，不影响 TUI 恢复。
		}
		if (tuiStopped) {
			tui.start();
			tui.requestRender(true);
		}
	}
}

function withEditorTui(ctx: ExtensionContext, edit: (tui: TUI) => Promise<string>): Promise<string> {
	const custom = ctx.ui.custom;
	if (typeof custom !== "function") return Promise.reject(new Error("当前界面不支持启动外部编辑器"));
	return new Promise((resolve, reject) => {
		void custom((tui, _theme, _keybindings, done) => {
			const component = { render: () => [], invalidate: () => {} };
			void edit(tui).then(
				(text) => { done(undefined); resolve(text); },
				(error: unknown) => { done(undefined); reject(error instanceof Error ? error : new Error(String(error))); },
			);
			return component;
		}).catch((error: unknown) => reject(error instanceof Error ? error : new Error(String(error))));
	});
}

// openPlanInExternalEditor 用临时 Markdown 打开当前计划正文，正常保存后返回是否有实质修改。
export async function openPlanInExternalEditor(ctx: ExtensionContext, planText: string, signal?: AbortSignal): Promise<PlanEditorOutcome> {
	if (signal?.aborted) return { status: "cancelled" };
	const command = resolveExternalEditorCommand(ctx);
	if (!command.trim()) return { status: "failed", message: "未配置外部编辑器命令" };
	let edited: string;
	try {
		edited = await withEditorTui(ctx, (tui) => editPlanText(tui, command, planText));
	} catch (error) {
		if (signal?.aborted) return { status: "cancelled" };
		const message = error instanceof Error ? error.message : String(error);
		return { status: "failed", message };
	}
	if (signal?.aborted) return { status: "cancelled" };
	if (typeof edited !== "string") return { status: "failed", message: "外部编辑器没有返回计划正文" };
	const next = normalizePlanText(edited);
	if (next === normalizePlanText(planText)) return { status: "unchanged", text: planText };
	return { status: "updated", text: next };
}
