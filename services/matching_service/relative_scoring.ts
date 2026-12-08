import type {
	RankCandidate,
	ScoringCriterion,
} from "../../core/protocol/interfaces/internal/types.js";

// Weighted relative scoring, shared by the ranking of one task (weighted_ranking.ts) and the
// matching of an assignment round (round_assignment.ts): the checks of criteria and candidates,
// each criterion's best value over a task's offers, and one candidate's score against those
// (_matching_service.md, Weighted relative scoring; ADR-021).
//
// Each value counts in proportion to the best one: a price twice the cheapest earns half the
// price's weight, whatever the other offers are. This is the linear scale transformation of simple
// additive weighting (Hwang & Yoon 1981, Multiple Attribute Decision Making: r = x_min / x for a
// cost, x / x_max for a benefit), with a baseline per criterion added to both sides where the
// unit starts too close to zero to compare by ratio (a pickup in 30 s is not four times as good
// as one in 2 min).
//
// It replaces min-max scaling, (value - min) / (max - min), which gave the best value all of a
// criterion's weight and the worst none, however close they were: a fare a few cents lower
// outweighed many minutes of waiting, and one far outlier flattened every difference among the
// rest (ADR-021).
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

// What one feature's values are compared against: the best value of the batch, and what is added
// to every value first so that none is negative (0 unless the batch has a negative value)
export type FeatureReference = {
	best: number;
	shift: number;
};

// Check the criteria and return their total weight, which scores are divided by
export function validateCriteria(criteria: ScoringCriterion[]): number {
	if (criteria.length === 0) {
		throw new RankingInputError("At least one scoring criterion is required");
	}

	// Feature names must be unique, weights whole percentages, directions lower or higher,
	// baselines whole and not negative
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
		if (
			criterion.baseline !== undefined &&
			(!Number.isSafeInteger(criterion.baseline) || criterion.baseline < 0)
		) {
			throw new RankingInputError(
				`Baseline for ${criterion.feature} must be a safe integer of 0 or more`,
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

// What every criterion's values are compared against over the batch: references[i] belongs to
// criteria[i]. A loop, not Math.min(...values): a batch can hold more candidates than a call
// takes arguments
export function calculateReferences(
	criteria: ScoringCriterion[],
	candidates: CandidateValues[],
): FeatureReference[] {
	return criteria.map(({ better }, index) => {
		let minimum = Number.POSITIVE_INFINITY;
		let maximum = Number.NEGATIVE_INFINITY;
		for (const { values } of candidates) {
			minimum = Math.min(minimum, values[index]);
			maximum = Math.max(maximum, values[index]);
		}
		// Ratios need values of 0 or more. Features are counts of a unit (seconds, meters, cents),
		// so a negative one is unusual; such a batch is moved up until its smallest value is 0
		const shift = minimum < 0 ? -minimum : 0;
		return { best: (better === "lower" ? minimum : maximum) + shift, shift };
	});
}

// One candidate's score: its weighted goodness over all criteria, scaled to 0..MAX_SCORE
export function calculateScore(
	criteria: ScoringCriterion[],
	values: number[],
	references: FeatureReference[],
	totalWeight: number,
): number {
	let weightedGoodness = 0;
	for (const [index, criterion] of criteria.entries()) {
		const { weightPercent, better, baseline = 0 } = criterion;
		const { best, shift } = references[index];
		const value = values[index] + shift;

		// Goodness from 1 (the best value of the batch) toward 0: the best value over this one
		// where lower is better, this one over the best where higher is, each on top of the
		// baseline. Nothing to divide by (every value 0, no baseline) -> all equal, 1 for everyone
		const [numerator, denominator] =
			better === "lower"
				? [best + baseline, value + baseline]
				: [value + baseline, best + baseline];
		const goodness = denominator === 0 ? 1 : numerator / denominator;
		weightedGoodness += weightPercent * goodness;
	}
	return Math.round((MAX_SCORE * weightedGoodness) / totalWeight);
}
