// Waits of a requester's task handle while its task space is not readable yet. The request write
// can finish before the coordinator has created the task space and added the requester
// (task_lifecycle.md, collecting); until then the space host refuses to follow it.
// Used by: RequesterTask (hivemind_requester.ts)

export interface TaskFollowingConfig {
	// Wait before the first retry; the coordinator usually grants access within one sync
	readonly firstRetryDelayMs: number;
	// Longest wait between retries: the wait doubles up to it and stays there. Retries do not stop
	// on their own, because the coordinator repeats failed writes until they land (ADR-007);
	// TaskHandle.close() ends them.
	readonly maxRetryDelayMs: number;
}

export const DEFAULT_TASK_FOLLOWING_CONFIG: TaskFollowingConfig = {
	firstRetryDelayMs: 50,
	maxRetryDelayMs: 1_000,
};
