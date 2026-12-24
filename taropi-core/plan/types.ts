export type Phase = "idle" | "planning" | "implementing";
export type PlanStatus = "planning" | "implementing" | "completed" | "exited";
export type PlanAction = "status" | "submit" | "complete" | "exit";

export interface AgentAssignment {
	name: string;
	cwd: string;
	task: string;
	branch?: string;
}

export interface PhaseConfig {
	model?: string;
	blockedTools: string[];
	prompt: string;
}

export type PlanConfig = Record<Phase, PhaseConfig>;

export interface PlanMetadata {
	schema: number;
	sessionId: string;
	status: PlanStatus;
	task: string;
	skill?: string;
	adjustmentRounds: number;
	pendingLaunch: boolean;
	agents?: AgentAssignment[];
	agentsDispatched?: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface PlanFile {
	path: string;
	metadata: PlanMetadata;
}

export interface PlanDocument {
	file: PlanFile;
	planText: string;
}

export interface WorkflowState {
	phase: Phase;
	task: string;
	skill?: string;
	planText: string;
	planFile?: PlanFile;
	adjustmentRounds: number;
	pendingLaunch: boolean;
	agents?: AgentAssignment[];
	agentsDispatched?: boolean;
}

export interface PlanRequest {
	action: PlanAction;
	text?: string;
	agents?: AgentAssignment[];
}

export interface PlanResult {
	text: string;
	terminate?: boolean;
}
