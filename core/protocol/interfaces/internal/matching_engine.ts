import type { RankCandidate, RankedOption, ScoringCriterion } from "./types.js";

/**
 * Ranks the accepted offers of one task.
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
}
