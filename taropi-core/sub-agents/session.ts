import { existsSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentAssignment } from "./types.ts";

export interface ForkChildSessionOptions {
	sessionDir?: string;
}

export interface ForkedChildSession {
	sessionFile: string;
	sessionId: string;
	name: string;
}

// forkChildSession 用 Pi 原生 forkFrom 从压缩后的主会话复制子会话，并立即写入会话名称。
export function forkChildSession(
	parentSessionFile: string | undefined,
	assignment: AgentAssignment,
	options: ForkChildSessionOptions = {},
): ForkedChildSession {
	if (!parentSessionFile || !existsSync(parentSessionFile)) {
		throw new Error("主会话尚未保存到文件，无法创建子会话");
	}
	const manager = SessionManager.forkFrom(parentSessionFile, assignment.cwd, options.sessionDir);
	const sessionId = manager.getSessionId();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("子会话文件创建后未持久化");
	manager.appendSessionInfo(assignment.name);
	return { sessionFile, sessionId, name: manager.getSessionName() ?? assignment.name };
}
