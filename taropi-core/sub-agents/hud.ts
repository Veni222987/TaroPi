import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { createHudClient } from "taropi-hud/api";
import type { HudTheme } from "taropi-hud/theme";
import type { SubAgentManager } from "./manager.ts";
import type { AgentRun } from "./types.ts";

const HUD_REFRESH_MS = 1_000;
const LABEL = "SubAgent:";
const SEPARATOR = " | ";
const WAITING_SUFFIX = "(待确认)";

// formatElapsed 输出紧凑耗时：13s、1m2s、1h2m。
function formatElapsed(startedAt: number, now: number): string {
	const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

// formatLine 把活跃子会话渲染成单行横向布局；超宽时均匀截短名称，保留耗时。
function formatLine(runs: readonly AgentRun[], theme: HudTheme, maxWidth: number, now: number): string {
	const width = Math.max(1, maxWidth);
	const label = theme.c(LABEL, theme.CYAN);
	const elapsedTexts = runs.map((run) => formatElapsed(run.startedAt, now));
	const fixed = elapsedTexts.reduce((sum, elapsed, index) => {
		const suffix = runs[index]?.status === "waiting" ? WAITING_SUFFIX : "";
		return sum + visibleWidth(`-${elapsed}${suffix}`);
	}, 0) + (runs.length - 1) * visibleWidth(SEPARATOR);
	const nameBudget = Math.max(1, Math.floor((width - visibleWidth(LABEL) - 1 - fixed) / runs.length));
	const items = runs.map((run, index) => {
		const name = truncateToWidth(run.name, nameBudget, "…");
		const elapsed = elapsedTexts[index]!;
		if (run.status === "waiting") return theme.c(`${name}-${elapsed}${WAITING_SUFFIX}`, theme.PINK);
		return `${theme.c(name, theme.FG)}${theme.dim(`-${elapsed}`)}`;
	});
	return truncateToWidth(`${label} ${items.join(theme.dim(SEPARATOR))}`, width);
}

// registerSubAgentHud 注册子代理工作版块；没有活跃子会话时返回空数组，不占据 HUD 行。
export function registerSubAgentHud(pi: ExtensionAPI, manager: SubAgentManager): () => void {
	const hud = createHudClient(pi);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const clearTimer = (): void => {
		if (timer) clearTimeout(timer);
		timer = undefined;
	};
	// 活跃期间每次渲染后预约下一次重绘，让耗时每秒滚动；同一时刻只保留一个定时器。
	const scheduleTick = (): void => {
		if (timer) return;
		timer = setTimeout(() => {
			timer = undefined;
			hud.render();
		}, HUD_REFRESH_MS);
		timer.unref?.();
	};
	hud.register({
		key: "sub-agents",
		refresh: () => undefined,
		render(_state, theme, width) {
			const active = manager.getActiveRuns();
			if (active.length === 0) {
				clearTimer();
				return [];
			}
			scheduleTick();
			return [formatLine(active, theme, width, Date.now())];
		},
	});
	return () => hud.render();
}
