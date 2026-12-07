import type {
	RankCandidate,
	RankedOption,
	RoundAssignment,
	RoundTask,
	ScoringCriterion,
} from "./types.js";

/**
 * Ranks the accepted offers of one task, and in an assignment round (ADR-012) picks one offer for
 * as many of the round's tasks as possible.
 *
 * Runs in-process in TypeScript for now. If it moves to its own service (possibly Java), this
 * interface gets an internal.hivemind.* XRPC lexicon with the same input and output types, and
 * the TypeScript side becomes a thin client of that service.
 *
 * Owner: coordinator.
 */
export interface MatchingEngine {
	/**
	 * Every candidate with a score from 0 to 1000, best first.
	 * -> a score compares one offer with the other offers of the same task only
	 * -> rejects when the criteria or candidates cannot be scored (`WeightedRanking`:
	 *    `RankingInputError`); the coordinator then ends the task in `failed`
	 * -> not yet handled: once ranking runs as its own service, a rejection can also be a temporary
	 *    network error, which should be retried instead of ending the task
	 */
	rank(
		criteria: ScoringCriterion[],
		candidates: RankCandidate[],
	): Promise<RankedOption[]>;

	/**
	 * One offer for as many of the round's tasks as possible, each agent at most once; among
	 * those, the set with the fewest fallback candidates, and among those the set that scores
	 * best over all tasks together.
	 * -> the tasks share one task type, and so the criteria
	 * -> a fallback candidate (ADR-013: a quick offer of an agent not asked for a precise one) is
	 *    taken only where it lets the round serve one more task
	 * -> values are compared over the whole round, unlike rank(): a task whose offers are all
	 *    slow does not count its best one as fully as a task with a fast one
	 * -> a task left out gets no assignment: its candidates' agents went to other tasks
	 * -> rejects like rank() for criteria or candidates it cannot score
	 */
	assignRound(
		criteria: ScoringCriterion[],
		tasks: RoundTask[],
	): Promise<RoundAssignment[]>;
}
