import type { ExtensionAPI, MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { registerSubAgentHud } from "./hud.ts";
import { getSubAgentCoordinator, SUB_AGENT_RESULT_MESSAGE, type SubAgentManager } from "./manager.ts";

// registerSubAgents 注册计划实施前的子会话派发、HUD、实时视图和会话守卫。
export function registerSubAgents(pi: ExtensionAPI): SubAgentManager | undefined {
	if (process.env.TAROPI_SUB_AGENT === "1") return undefined;
	const manager = getSubAgentCoordinator();
	const renderHud = registerSubAgentHud(pi, manager);
	manager.attach(pi, renderHud);

	const renderer: MessageRenderer<Record<string, unknown>> = (message, options, theme) => {
		const details = (typeof message.details === "object" && message.details !== null ? message.details : {}) as Record<string, unknown>;
		const name = typeof details.name === "string" ? details.name : "子会话";
		const status = typeof details.status === "string" ? details.status : "completed";
		const label = status === "completed" ? "已完成" : status === "interrupted" ? "已中止" : "失败";
		const color = status === "completed" ? "success" : status === "interrupted" ? "warning" : "error";
		const cwd = typeof details.cwd === "string" ? ` · ${details.cwd}` : "";
		return new Text(theme.fg(color, `🤖 子会话「${name}」${label}${cwd}`), options.outputPad, 0);
	};
	pi.registerMessageRenderer(SUB_AGENT_RESULT_MESSAGE, renderer);

	pi.on("session_start", (_event, ctx) => {
		manager.bindContext(ctx);
	});
	pi.on("session_shutdown", async (event) => {
		if (event.reason === "quit") await manager.shutdown();
		else manager.unbindContext();
	});
	pi.on("session_before_switch", (event, ctx) => {
		if (!manager.isActiveSessionFile(event.targetSessionFile)) return undefined;
		ctx.ui.notify("该子会话正在后台运行，请按 Ctrl+R 打开实时视图，不能直接切换", "warning");
		return { cancel: true };
	});
	return manager;
}
