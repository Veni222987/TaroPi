import type { AgentAssignment } from "../plan/types.ts";

export type { AgentAssignment } from "../plan/types.ts";

export type AgentRunStatus = "running" | "waiting" | "completed" | "failed" | "interrupted";

export interface AgentRun {
	id: string;
	name: string;
	cwd: string;
	task: string;
	branch?: string;
	parentSessionId: string;
	parentSessionFile?: string;
	sessionFile?: string;
	status: AgentRunStatus;
	startedAt: number;
	endedAt?: number;
	pid?: number;
	currentTool?: string;
	finalText?: string;
	error?: string;
}

export interface DispatchOptions {
	assignments: AgentAssignment[];
	parentSessionId: string;
	parentSessionFile?: string;
	parentCwd: string;
	planText: string;
	planFile?: string;
	model?: string;
}

export interface RpcExtensionUiRequest {
	type: "extension_ui_request";
	id: string;
	method: string;
	title?: string;
	message?: string;
	options?: string[];
	placeholder?: string;
	prefill?: string;
	notifyType?: "info" | "warning" | "error";
	statusKey?: string;
	statusText?: string;
	widgetKey?: string;
	widgetLines?: string[];
	widgetPlacement?: string;
	text?: string;
	[key: string]: unknown;
}

export interface RpcSessionEvent {
	type: string;
	aborted?: boolean;
	message?: unknown;
	assistantMessageEvent?: {
		type?: string;
		contentIndex?: number;
		delta?: string;
		content?: string;
		id?: string;
		toolName?: string;
		toolCall?: unknown;
		[key: string]: unknown;
	};
	toolCallId?: string;
	toolName?: string;
	args?: unknown;
	partialResult?: unknown;
	result?: {
		content?: Array<{ type?: string; text?: string; [key: string]: unknown }>;
		details?: unknown;
	};
	isError?: boolean;
	durationMs?: number;
	[key: string]: unknown;
}

export interface RpcResponseRecord {
	type: "response";
	id?: string;
	command: string;
	success: boolean;
	error?: string;
	data?: unknown;
}
