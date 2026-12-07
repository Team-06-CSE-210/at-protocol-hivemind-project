import type {
	RankCandidate,
	ScoringCriterion,
} from "../../core/protocol/interfaces/internal/types.js";

// Weighted min-max scoring, shared by the ranking of one task (weighted_ranking.ts) and the
// matching of an assignment round (round_assignment.ts): the checks of criteria and candidates,
// each criterion's range over a batch, and one candidate's score against those ranges
// (_matching_service.md, Weighted min-max scoring).
// Used by: weighted_ranking.ts, round_assignment.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Score of a candidate that is best on every criterion
// (internal.hivemind.coordinator.defs#rankedOption: score from 0 to 1000)
export const MAX_SCORE = 1000;

// Highest weight of one criterion
// (internal.hivemind.coordinator.defs#scoringCriterion: weightPercent from 0 to 100)
const MAX_WEIGHT_PERCENT = 100;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Errors
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Criteria or candidates the ranking cannot score. The coordinator then ends the task in failed
export class RankingInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RankingInputError";
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// One candidate's value for every criterion: values[i] belongs to criteria[i]
export type CandidateValues = {
	optionId: string;
	values: number[];
};

// The lowest and highest value of one feature over the batch
export type FeatureRange = {
	minimum: number;
	maximum: number;
};

// Check the criteria and return their total weight, which scores are divided by
export function validateCriteria(criteria: ScoringCriterion[]): number {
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
export function validateCandidates(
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

// The range of every criterion over the batch: ranges[i] belongs to criteria[i]. A loop, not
// Math.min(...values): a round passes every task's candidates, more than a call takes arguments
export function calculateRanges(
	criteria: ScoringCriterion[],
	candidates: CandidateValues[],
): FeatureRange[] {
	return criteria.map((_, index) => {
		let minimum = Number.POSITIVE_INFINITY;
		let maximum = Number.NEGATIVE_INFINITY;
		for (const { values } of candidates) {
			minimum = Math.min(minimum, values[index]);
			maximum = Math.max(maximum, values[index]);
		}
		return { minimum, maximum };
	});
}

// One candidate's score: its weighted goodness over all criteria, scaled to 0..MAX_SCORE
export function calculateScore(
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
