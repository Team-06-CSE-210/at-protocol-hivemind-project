import type { TaskPhase } from "../../protocol/interfaces/internal/task_phases.js";
import type {
	AgentStatus,
	Did,
	Nsid,
} from "../../protocol/interfaces/internal/types.js";
import type { TasksConfig } from "../config/tasks_config.js";

// The rules of the task lifecycle as functions (core/protocol/interfaces/external/task_lifecycle.md).
// Used by: runtime/task_runner.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Phases
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The phases and which of them end a task: core/protocol/interfaces/internal/task_phases.ts

// Every phase change task_lifecycle.md allows; cancelling is possible until an end phase
const NEXT_PHASES: Readonly<Record<string, readonly TaskPhase[]>> = {
	collecting: [
		"awaitingSelection",
		"assigned",
		"noOffers",
		"failed",
		"cancelled",
	],
	awaitingSelection: ["assigned", "expired", "cancelled"],
	assigned: ["completed", "failed", "cancelled"],
};

export function canChangePhase(from: string, to: TaskPhase): boolean {
	return NEXT_PHASES[from]?.includes(to) ?? false;
}

// Where collecting leads when it ends: no accepted offer, the requester picks, or the best wins.
// selectionMode defaults to auto, as in the request lexicon.
export function phaseAfterCollection(
	selectionMode: string | undefined,
	acceptedOfferCount: number,
): TaskPhase {
	if (acceptedOfferCount === 0) {
		return "noOffers";
	}
	return selectionMode === "choose" ? "awaitingSelection" : "assigned";
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Deadlines
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A feed's answer window within the coordinator's bounds
export function clampAnswerWindow(
	answerWindowMs: number,
	config: TasksConfig,
): number {
	return Math.min(
		config.maxAnswerWindowMs,
		Math.max(config.minAnswerWindowMs, answerWindowMs),
	);
}

// respondBy = dispatch time + the longest answer window among the matched feeds, with assignment
// rounds at least minAnswerWindowRounds intervals, capped by the request's maxWaitMs
export function respondBy(
	dispatchedAt: Date,
	feedAnswerWindowsMs: readonly number[],
	maxWaitMs: number | undefined,
	config: TasksConfig,
): Date {
	const longestWindowMs = Math.max(
		config.minAnswerWindowMs,
		Math.min(
			config.maxAnswerWindowMs,
			config.assignmentIntervalMs * config.minAnswerWindowRounds,
		),
		...feedAnswerWindowsMs.map((windowMs) =>
			clampAnswerWindow(windowMs, config),
		),
	);
	const windowMs =
		maxWaitMs === undefined
			? longestWindowMs
			: Math.max(
					config.minAnswerWindowMs,
					Math.min(longestWindowMs, maxWaitMs),
				);
	return new Date(dispatchedAt.getTime() + windowMs);
}

// The next assignment round after now: the next multiple of intervalMs since 1970, so every process
// that knows the interval knows when rounds run (ADR-012)
export function nextRoundAt(now: Date, intervalMs: number): Date {
	return new Date((Math.floor(now.getTime() / intervalMs) + 1) * intervalMs);
}

// Delay before the next attempt at writes that failed: doubling from firstRetryDelayMs, at most
// maxRetryDelayMs. failedAttempts counts the failures so far (1 after the first)
export function retryDelayMs(
	failedAttempts: number,
	config: TasksConfig,
): number {
	const exponent = Math.max(0, failedAttempts - 1);
	return Math.min(
		config.maxRetryDelayMs,
		config.firstRetryDelayMs * 2 ** exponent,
	);
}

// selectBy = ranking time + the selection window (choose mode)
export function selectBy(rankedAt: Date, config: TasksConfig): Date {
	return new Date(rankedAt.getTime() + config.selectionWindowMs);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Pre-filtered dispatch (ADR-017)
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Agents a batch (from 1) names in all, before the load and the free agents limit it: the task
// type's first batch, times searchGrowthFactor for every later batch
export function batchTarget(
	taskType: Nsid,
	batch: number,
	config: TasksConfig,
): number {
	const first =
		config.candidatesPerTaskType?.[taskType] ?? config.candidatesPerTask;
	return Math.round(first * config.searchGrowthFactor ** (batch - 1));
}

// The fewest agents a batch names in all however high the load: minCandidatesPerTask, grown the
// same way, never more than the batch's target
export function batchMinimum(
	taskType: Nsid,
	batch: number,
	config: TasksConfig,
): number {
	return Math.min(
		batchTarget(taskType, batch, config),
		Math.round(
			config.minCandidatesPerTask * config.searchGrowthFactor ** (batch - 1),
		),
	);
}

// Agents a batch names in all: its target, less what the budget no longer allows, at least its
// minimum, and never fewer than the batches before named (they stay asked)
export function batchSize(
	taskType: Nsid,
	batch: number,
	askedBefore: number,
	budgetLeft: number,
	config: TasksConfig,
): number {
	const target = batchTarget(taskType, batch, config);
	const affordable = askedBefore + Math.max(0, budgetLeft);
	return Math.max(
		askedBefore,
		batchMinimum(taskType, batch, config),
		Math.min(target, affordable),
	);
}

// The agents to ask, best first: those whose status says they are available and fit the task
// (score: lower is better, undefined does not fit), then those without a known status, each in a
// fixed order. Agents whose status says they are busy, or that do not fit, are left out
export function rankCandidates(
	agents: ReadonlyArray<{ agent: Did; status?: AgentStatus }>,
	score: (status: AgentStatus) => number | undefined,
): Did[] {
	const known: Array<{ agent: Did; score: number }> = [];
	const unknown: Did[] = [];
	for (const { agent, status } of agents) {
		if (status === undefined) {
			unknown.push(agent);
			continue;
		}
		if (status.operationalStatus !== "available") {
			continue;
		}
		const fit = score(status);
		if (fit !== undefined) {
			known.push({ agent, score: fit });
		}
	}
	known.sort((a, b) => a.score - b.score || (a.agent < b.agent ? -1 : 1));
	unknown.sort();
	return [...known.map(({ agent }) => agent), ...unknown];
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Collection
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Collection ends early once every eligible agent has answered, with an offer or a decline
export function everyEligibleAgentAnswered(
	eligibleAgents: ReadonlySet<Did>,
	answeredAgents: ReadonlySet<Did>,
): boolean {
	if (eligibleAgents.size === 0) {
		return false;
	}
	for (const agent of eligibleAgents) {
		if (!answeredAgents.has(agent)) {
			return false;
		}
	}
	return true;
}
