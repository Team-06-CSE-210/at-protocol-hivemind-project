// Waits of a requester's task handle while its task space is not readable yet. The request write
// can finish before the coordinator has created the task space and added the requester
// (task_lifecycle.md, collecting); until then the space host refuses to follow it.
// Used by: RequesterTask (hivemind_requester.ts)

export interface TaskFollowingConfig {
	// Wait before the first try: the coordinator has to see the request before it opens the task
	// space, so a try right after the request write is always refused
	readonly firstTryDelayMs: number;
	// Wait before the first retry; the coordinator usually grants access within a second
	readonly firstRetryDelayMs: number;
	// Longest wait between retries: the wait doubles up to it and stays there. Retries do not stop
	// on their own, because the coordinator repeats failed writes until they land (ADR-007);
	// TaskHandle.close() ends them.
	readonly maxRetryDelayMs: number;
}

// Each try costs the requester's PDS a delegation token and the space host an authorization, both
// signed. A coordinator under load grants access later, so tries every second made the load worse:
// in the load test at 200 taxis and 150 riders (docs/Load_Test.md), these waits cut the task space
// credentials asked for, the most frequent call, by a third. Waiting half a second before the first
// try spares about one refused try per request
export const DEFAULT_TASK_FOLLOWING_CONFIG: TaskFollowingConfig = {
	firstTryDelayMs: 500,
	firstRetryDelayMs: 500,
	maxRetryDelayMs: 4_000,
};
