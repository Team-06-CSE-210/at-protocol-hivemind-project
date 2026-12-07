import type { MatchingEngine } from "../../core/protocol/interfaces/internal/matching_engine.js";
import type {
	RankCandidate,
	RankedOption,
	RoundAssignment,
	RoundTask,
	ScoringCriterion,
} from "../../core/protocol/interfaces/internal/types.js";
import {
	calculateRanges,
	calculateScore,
	validateCandidates,
	validateCriteria,
} from "./min_max_scoring.js";
import { assignRoundTasks } from "./round_assignment.js";

// The ranking's errors are defined with the scoring; callers keep importing them from here
export { RankingInputError } from "./min_max_scoring.js";

// WeightedRanking: the matching service (MatchingEngine, core/protocol/interfaces/internal/matching_engine.ts).
// Used by: core/coordinator/main.ts (selectServices); called in task_runner.ts when collection ends
//
// Weighted min-max scoring as described in _matching_service.md (min_max_scoring.ts). A score
// compares one offer with the other offers of the same task; it says nothing about offers of
// other tasks. An assignment round compares them over the whole round (round_assignment.ts).

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Ranking
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Score every candidate from 0 to MAX_SCORE and sort them best first
// -> per criterion, the best value of this batch counts fully and the worst not at all
// -> a criterion on which every candidate has the same value counts fully for all of them
// -> equal scores, also after rounding, keep the input order (the coordinator passes arrival order)
// -> throws RankingInputError for criteria or candidates it cannot score
export function rankCandidates(
	criteria: ScoringCriterion[],
	candidates: RankCandidate[],
): RankedOption[] {
	const totalWeight = validateCriteria(criteria);
	const candidateValues = validateCandidates(criteria, candidates);
	if (candidateValues.length === 0) {
		return [];
	}

	// Each criterion's range over this batch is what its values are scaled against
	const ranges = calculateRanges(criteria, candidateValues);

	// Sort by score; the arrival index breaks ties so the order does not depend on the sort
	return candidateValues
		.map((candidate, arrivalIndex) => ({
			arrivalIndex,
			optionId: candidate.optionId,
			score: calculateScore(criteria, candidate.values, ranges, totalWeight),
		}))
		.sort(
			(left, right) =>
				right.score - left.score || left.arrivalIndex - right.arrivalIndex,
		)
		.map(({ optionId, score }) => ({ optionId, score }));
}

// The in-process matching service the coordinator calls
export class WeightedRanking implements MatchingEngine {
	// Rank the accepted offers of one task, best first
	// -> rejects with RankingInputError for criteria or candidates it cannot score
	async rank(
		criteria: ScoringCriterion[],
		candidates: RankCandidate[],
	): Promise<RankedOption[]> {
		return rankCandidates(criteria, candidates);
	}

	// One offer for as many of an assignment round's tasks as possible, each agent once, best
	// over all of them (round_assignment.ts)
	// -> rejects with RankingInputError for criteria or candidates it cannot score
	async assignRound(
		criteria: ScoringCriterion[],
		tasks: RoundTask[],
	): Promise<RoundAssignment[]> {
		return assignRoundTasks(criteria, tasks);
	}
}
