import type { MatchingEngine } from "../../core/protocol/interfaces/internal/matching_engine.js";
import type {
	RankCandidate,
	RankedOption,
	ScoringCriterion,
} from "../../core/protocol/interfaces/internal/types.js";

// WeightedRanking: the matching service (MatchingEngine, core/protocol/interfaces/internal/matching_engine.ts).
// Used by: core/coordinator/main.ts (selectServices); called in task_runner.ts when collection ends
//
// Weighted min-max scoring as described in _matching_service.md. A score compares one offer with
// the other offers of the same task; it says nothing about offers of other tasks.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Score of a candidate that is best on every criterion
// (internal.hivemind.coordinator.defs#rankedOption: score from 0 to 1000)
const MAX_SCORE = 1000;

// Highest weight of one criterion
// (internal.hivemind.coordinator.defs#scoringCriterion: weightPercent from 0 to 100)
const MAX_WEIGHT_PERCENT = 100;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Ranking
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Criteria or candidates the ranking cannot score. The coordinator then ends the task in failed
export class RankingInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RankingInputError";
	}
}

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
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// One candidate's value for every criterion: values[i] belongs to criteria[i]
type CandidateValues = {
	optionId: string;
	values: number[];
};

// The lowest and highest value of one feature over the batch
type FeatureRange = {
	minimum: number;
	maximum: number;
};

// Check the criteria and return their total weight, which scores are divided by
function validateCriteria(criteria: ScoringCriterion[]): number {
	if (criteria.length === 0) {
		throw new RankingInputError("At least one scoring criterion is required");
	}

	// Feature names must be unique, weights whole percentages, directions lower or higher
	const features = new Set<string>();
	let totalWeight = 0;
	for (const criterion of criteria) {
		if (criterion.feature.trim().length === 0) {
			throw new RankingInputError("Criterion feature names cannot be empty");
		}
		if (features.has(criterion.feature)) {
			throw new RankingInputError(
				`Duplicate scoring criterion: ${criterion.feature}`,
			);
		}
		features.add(criterion.feature);

		if (
			!Number.isInteger(criterion.weightPercent) ||
			criterion.weightPercent < 0 ||
			criterion.weightPercent > MAX_WEIGHT_PERCENT
		) {
			throw new RankingInputError(
				`Weight for ${criterion.feature} must be an integer from 0 to ${MAX_WEIGHT_PERCENT}`,
			);
		}
		if (criterion.better !== "lower" && criterion.better !== "higher") {
			throw new RankingInputError(
				`Direction for ${criterion.feature} must be lower or higher`,
			);
		}
		totalWeight += criterion.weightPercent;
	}

	// Weights are divided by their total, so they need not add up to 100, but cannot all be 0
	if (totalWeight === 0) {
		throw new RankingInputError(
			"Scoring criteria must have positive total weight",
		);
	}
	return totalWeight;
}

// Check the candidates and line their values up with the criteria
function validateCandidates(
	criteria: ScoringCriterion[],
	candidates: RankCandidate[],
): CandidateValues[] {
	const optionIds = new Set<string>();
	return candidates.map((candidate) => {
		// Option IDs must be unique, since the coordinator maps scores back by them
		if (candidate.optionId.trim().length === 0) {
			throw new RankingInputError("Candidate option IDs cannot be empty");
		}
		if (optionIds.has(candidate.optionId)) {
			throw new RankingInputError(
				`Duplicate candidate option ID: ${candidate.optionId}`,
			);
		}
		optionIds.add(candidate.optionId);

		// Each feature once, as a safe integer (lexicons have no floats)
		const valueByFeature = new Map<string, number>();
		for (const featureValue of candidate.values) {
			if (valueByFeature.has(featureValue.feature)) {
				throw new RankingInputError(
					`Candidate ${candidate.optionId} has duplicate feature ${featureValue.feature}`,
				);
			}
			if (!Number.isSafeInteger(featureValue.value)) {
				throw new RankingInputError(
					`Candidate ${candidate.optionId} feature ${featureValue.feature} must be a safe integer`,
				);
			}
			valueByFeature.set(featureValue.feature, featureValue.value);
		}

		// Every criterion needs a value; extra features are ignored
		const values = criteria.map(({ feature }) => {
			const value = valueByFeature.get(feature);
			if (value === undefined) {
				throw new RankingInputError(
					`Candidate ${candidate.optionId} is missing feature ${feature}`,
				);
			}
			return value;
		});
		return { optionId: candidate.optionId, values };
	});
}

// The range of every criterion over the batch: ranges[i] belongs to criteria[i]
function calculateRanges(
	criteria: ScoringCriterion[],
	candidates: CandidateValues[],
): FeatureRange[] {
	return criteria.map((_, index) => {
		const column = candidates.map(({ values }) => values[index]);
		return { minimum: Math.min(...column), maximum: Math.max(...column) };
	});
}

// One candidate's score: its weighted goodness over all criteria, scaled to 0..MAX_SCORE
function calculateScore(
	criteria: ScoringCriterion[],
	values: number[],
	ranges: FeatureRange[],
	totalWeight: number,
): number {
	let weightedGoodness = 0;
	for (const [index, { weightPercent, better }] of criteria.entries()) {
		const value = values[index];
		const { minimum, maximum } = ranges[index];

		// Goodness from 0 (worst value of the batch) to 1 (best); all equal -> 1 for everyone
		const span = maximum - minimum;
		const goodness =
			span === 0
				? 1
				: better === "lower"
					? (maximum - value) / span
					: (value - minimum) / span;
		weightedGoodness += weightPercent * goodness;
	}
	return Math.round((MAX_SCORE * weightedGoodness) / totalWeight);
}
