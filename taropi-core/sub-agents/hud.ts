import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHudClient } from "taropi-hud/api";
import type { SubAgentManager } from "./manager.ts";

function formatElapsed(startedAt: number, now: number): string {
	const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`;
}

// registerSubAgentHud 注册子代理工作版块；没有活跃子会话时返回空数组，不占据 HUD 行。
export function registerSubAgentHud(pi: ExtensionAPI, manager: SubAgentManager): () => void {
	const hud = createHudClient(pi);
	hud.register({
		key: "sub-agents",
		refresh: () => undefined,
		render(_state, theme) {
			const active = manager.getActiveRuns();
			if (active.length === 0) return [];
			const now = Date.now();
			const waiting = active.filter((run) => run.status === "waiting").length;
			const summary = [
				theme.c("🤖 子代理", theme.CYAN),
				theme.c(`${active.length} 工作中`, theme.YELLOW),
				waiting > 0 ? theme.c(`${waiting} 等待确认`, theme.PINK) : "",
			].filter(Boolean).join(" ");
			const lines = [summary];
			for (const run of active.slice(0, 2)) {
				const state = run.status === "waiting" ? theme.c("等待确认", theme.PINK) : theme.c("运行中", theme.YELLOW);
				const tool = run.currentTool ? clip(run.currentTool, 16) : "思考中";
				lines.push(`${theme.c(clip(run.name, 16), theme.FG)} ${state} ${theme.dim(`${tool} · ${formatElapsed(run.startedAt, now)}`)}`);
			}
			return lines.slice(0, 3);
		},
	});
	return () => hud.render();
}
