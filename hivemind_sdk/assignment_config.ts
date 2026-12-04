// How long an agent keeps trying when it carries out assignments (AgentAssignmentRunner, K5).
// Used by: hivemind_agent.ts

export interface AssignmentConfig {
	// How long the agent keeps looking at a refused task space after the task's collection
	// ended, counted in waits, before the task counts as lost. The coordinator adds the winner
	// when it assigns: in auto mode right away, in choose mode once the requester selects, within
	// the coordinator's selection window (60 s by default; task_lifecycle.md). Its retried writes
	// add about half a minute (ADR-007)
	readonly accessWindowMs: number;
	// Longest wait between two looks at a refused task space; short, so a winner starts soon
	readonly maxAccessRetryDelayMs: number;
	// Tries per verification and per progress write
	readonly maxAttempts: number;
	// Wait after the first failed try; each later wait doubles, up to maxRetryDelayMs (and up to
	// maxAccessRetryDelayMs for the task space)
	readonly retryDelayMs: number;
	readonly maxRetryDelayMs: number;
}

// Two minutes for the selection window and the coordinator's retries; verification and
// progress writes: six tries over about 31 s, like the coordinator's own retries (ADR-007)
export const DEFAULT_ASSIGNMENT_CONFIG: AssignmentConfig = {
	accessWindowMs: 120_000,
	maxAccessRetryDelayMs: 8_000,
	maxAttempts: 6,
	retryDelayMs: 1_000,
	maxRetryDelayMs: 60_000,
};
