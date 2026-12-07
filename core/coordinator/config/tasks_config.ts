// Timing of a task's lifecycle (interfaces/external/task_lifecycle.md).
// Used by: library/task_rules.ts, runtime/task_runner.ts

export interface TasksConfig {
	// Shortest answer window the coordinator uses; shorter feed windows are raised to it. It also
	// overrides a request's maxWaitMs, so keep it at or below the request lexicon's minimum for
	// maxWaitMs (50), or the requester's cap is no longer a cap
	readonly minAnswerWindowMs: number;
	// Longest answer window the coordinator uses; longer feed windows are cut to it
	readonly maxAnswerWindowMs: number;
	// Time the requester has to pick an option in choose mode
	readonly selectionWindowMs: number;
	// Time the assigned agent has to report its first progress; without one the task fails and
	// the agent is free again (ADR-010). Counted from the assignment, and again from a restart
	readonly startWindowMs: number;
	// Assignment rounds (ADR-012): every assignmentIntervalMs, at the multiples of it since 1970,
	// the coordinator assigns every task whose collection has ended at once, so the best agents
	// are spread over the waiting tasks instead of going to whichever task closes first. A task
	// waits at most this long after its collection ended. 0: each task is assigned as soon as its
	// collection ends
	readonly assignmentIntervalMs: number;
	// Two-step offers (ADR-013): precise offers the agents of a task type can afford per minute, by
	// task type NSID, where a deployment's differ from the task type's own (RefinementProfile)
	readonly refinementBudgetsPerMinute?: Readonly<Record<string, number>>;
	// Delay before writes that failed (space writes, billing, storing an offer change) are tried
	// again; it doubles with every failed attempt, up to maxRetryDelayMs
	readonly firstRetryDelayMs: number;
	readonly maxRetryDelayMs: number;
}

// Answer-window bounds as in the feed declaration lexicon (answerWindowMs: 50 to 600,000)
export const DEFAULT_TASKS_CONFIG: TasksConfig = {
	minAnswerWindowMs: 50,
	maxAnswerWindowMs: 600_000,
	selectionWindowMs: 60_000,
	startWindowMs: 60_000,
	assignmentIntervalMs: 10_000,
	firstRetryDelayMs: 1_000,
	maxRetryDelayMs: 60_000,
};
