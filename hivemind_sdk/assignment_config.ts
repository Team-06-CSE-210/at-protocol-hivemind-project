// How long an agent keeps trying when it carries out assignments (AgentAssignmentRunner, K5).
// Used by: hivemind_agent.ts

export interface AssignmentConfig {
	// How long the agent keeps trying to reach a task space after the task's dispatches closed,
	// counted in waits, when the space host cannot be reached. A refusal is final: the coordinator
	// closes the dispatches only after the winner joined the task space (ADR-016)
	readonly accessWindowMs: number;
	// Longest wait between two tries at a task space that could not be reached
	readonly maxAccessRetryDelayMs: number;
	// Tries per verification and per progress write
	readonly maxAttempts: number;
	// Wait after the first failed try; each later wait doubles, up to maxRetryDelayMs (and up to
	// maxAccessRetryDelayMs for the task space)
	readonly retryDelayMs: number;
	readonly maxRetryDelayMs: number;
}

// Two minutes to reach the task space; verification and progress writes: six tries over about
// 31 s, like the coordinator's own retries (ADR-007)
export const DEFAULT_ASSIGNMENT_CONFIG: AssignmentConfig = {
	accessWindowMs: 120_000,
	maxAccessRetryDelayMs: 8_000,
	maxAttempts: 6,
	retryDelayMs: 1_000,
	maxRetryDelayMs: 60_000,
};
