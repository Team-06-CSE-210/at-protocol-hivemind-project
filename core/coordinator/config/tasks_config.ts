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
	// Time an assigned agent that reports itself available again (agent.status) has to report
	// progress or busy; without either it has dropped the task (a restart, say): the task fails
	// and the agent is free again (ADR-024)
	readonly abandonWindowMs: number;
	// Assignment rounds (ADR-012): every assignmentIntervalMs, at the multiples of it since 1970,
	// the coordinator assigns every task whose collection has ended at once, so the best agents
	// are spread over the waiting tasks instead of going to whichever task closes first. A task
	// waits at most this long after its collection ended. 0: each task is assigned as soon as its
	// collection ends
	readonly assignmentIntervalMs: number;
	// Two-step offers (ADR-013): precise offers the agents of a task type can afford per minute, by
	// task type NSID, where a deployment's differ from the task type's own (RefinementProfile)
	readonly refinementBudgetsPerMinute?: Readonly<Record<string, number>>;
	// With assignment rounds, the answer window lasts at least this many intervals, so the agents
	// asked always have longer than the wait for the next round. A request's maxWaitMs still caps it
	readonly minAnswerWindowRounds: number;
	// Pre-filtered dispatch (ADR-017): a dispatch names the agents that may answer, those that fit
	// the task best by their agent.status (TaskTypeModule.candidateScore). The first batch names
	// candidatesPerTask of them, or a task type's own number (candidatesPerTaskType, by NSID)
	readonly candidatesPerTask: number;
	readonly candidatesPerTaskType?: Readonly<Record<string, number>>;
	// While none of the agents asked takes the task, the next batch asks searchGrowthFactor times as
	// many, up to searchBatches batches; then the task ends in noOffers. A request with widestSearch
	// starts at the last batch
	readonly searchBatches: number;
	readonly searchGrowthFactor: number;
	// The load the agents' answers put on the network: the coordinator names at most
	// candidateBudgetPerMinute agents per minute and task type (candidateBudgetsPerMinute, by NSID,
	// where they differ). Past it the batches shrink, but never below minCandidatesPerTask (times
	// the growth of later batches)
	readonly candidateBudgetPerMinute: number;
	readonly candidateBudgetsPerMinute?: Readonly<Record<string, number>>;
	readonly minCandidatesPerTask: number;
	// An agent.status older than this counts as unknown: agents report at a fixed interval and
	// whenever they become busy or available again
	readonly statusMaxAgeMs: number;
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
	abandonWindowMs: 60_000,
	assignmentIntervalMs: 10_000,
	minAnswerWindowRounds: 1.5,
	candidatesPerTask: 20,
	searchBatches: 3,
	searchGrowthFactor: 2,
	// 20 answers a second: at the 20 agents of a first batch, a new task every second
	candidateBudgetPerMinute: 1_200,
	minCandidatesPerTask: 10,
	statusMaxAgeMs: 600_000,
	firstRetryDelayMs: 1_000,
	maxRetryDelayMs: 60_000,
};
