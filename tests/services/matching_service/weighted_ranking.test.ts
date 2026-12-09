import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
	RankCandidate,
	ScoringCriterion,
} from "../../../core/protocol/interfaces/internal/types.js";
import {
	RankingInputError,
	rankCandidates,
	WeightedRanking,
} from "../../../services/matching_service/weighted_ranking.js";

// WeightedRanking as the coordinator calls it: scores from 0 to 1000, best first, each value in
// proportion to the best one (ADR-021), for the ride criteria and for edge cases (equal values,
// ties, rounding, zeros, baselines, invalid input). How the task runner uses the real matcher is
// in tests/coordinator/runtime/task_runner.test.ts.

const rideCriteria: ScoringCriterion[] = [
	{ feature: "pickupEtaSeconds", weightPercent: 50, better: "lower" },
	{ feature: "price", weightPercent: 40, better: "lower" },
	{ feature: "tripDurationSeconds", weightPercent: 10, better: "lower" },
];

// The same with the ride's baseline for the pickup time (taxi_ride.ts): 20 minutes
const rideCriteriaWithBaseline: ScoringCriterion[] = [
	{ ...rideCriteria[0], baseline: 1_200 },
	rideCriteria[1],
	rideCriteria[2],
];

function candidate(
	optionId: string,
	pickupEtaSeconds: number,
	price: number,
	tripDurationSeconds: number,
): RankCandidate {
	return {
		optionId,
		values: [
			{ feature: "pickupEtaSeconds", value: pickupEtaSeconds },
			{ feature: "price", value: price },
			{ feature: "tripDurationSeconds", value: tripDurationSeconds },
		],
	};
}

describe("rankCandidates", () => {
	it("scores ride features against the best offer, applies weights, and keeps arrival order for ties", () => {
		const result = rankCandidates(rideCriteria, [
			candidate("offer-b", 240, 1_000, 600),
			candidate("offer-a", 120, 2_000, 900),
			candidate("offer-c", 180, 1_200, 600),
		]);

		// offer-a: 500 × 120/120 + 400 × 1000/2000 + 100 × 600/900 = 766.7
		// offer-c: 500 × 120/180 + 400 × 1000/1200 + 100 × 600/600 = 766.7
		// offer-b: 500 × 120/240 + 400 × 1000/1000 + 100 × 600/600 = 750
		assert.deepEqual(result, [
			{ optionId: "offer-a", score: 767 },
			{ optionId: "offer-c", score: 767 },
			{ optionId: "offer-b", score: 750 },
		]);
	});

	it("counts a value in proportion to the best one, not to the spread of the batch", () => {
		// Twice, three times, four times the lowest price: a half, a third, a quarter of the weight
		assert.deepEqual(
			rankCandidates(
				[{ feature: "price", weightPercent: 100, better: "lower" }],
				[1, 2, 3, 4].map((price) => candidate(String(price), 0, price, 0)),
			),
			[
				{ optionId: "1", score: 1000 },
				{ optionId: "2", score: 500 },
				{ optionId: "3", score: 333 },
				{ optionId: "4", score: 250 },
			],
		);
	});

	it("does not let a fare a few cents lower outweigh many minutes of waiting", () => {
		// Min-max scaling gave the far taxi all of the price's and the trip's weight for 47 cents
		// and 93 s, and ranked it first; in proportion, both are a few points
		const [first, second] = rankCandidates(rideCriteriaWithBaseline, [
			candidate("far-and-47-cents-cheaper", 1_739, 2_164, 937),
			candidate("near", 191, 2_211, 1_030),
		]);
		assert.deepEqual(first, { optionId: "near", score: 982 });
		assert.deepEqual(second, {
			optionId: "far-and-47-cents-cheaper",
			score: 737,
		});
	});

	it("leaves every score as it is when a worse candidate joins", () => {
		const two = [
			candidate("near", 200, 2_000, 600),
			candidate("mid", 500, 1_900, 600),
		];
		const withOutlier = [...two, candidate("outlier", 9_000, 5_000, 600)];
		assert.deepEqual(rankCandidates(rideCriteriaWithBaseline, two), [
			{ optionId: "near", score: 980 },
			{ optionId: "mid", score: 912 },
		]);
		assert.deepEqual(rankCandidates(rideCriteriaWithBaseline, withOutlier), [
			{ optionId: "near", score: 980 },
			{ optionId: "mid", score: 912 },
			{ optionId: "outlier", score: 321 },
		]);
	});

	it("compares values on top of a criterion's baseline", () => {
		const twoAndSixMinutes = [
			candidate("two", 120, 0, 0),
			candidate("six", 360, 0, 0),
		];
		// By plain ratio, 6 min is a third as good as 2 min
		assert.deepEqual(
			rankCandidates(
				[{ feature: "pickupEtaSeconds", weightPercent: 100, better: "lower" }],
				twoAndSixMinutes,
			),
			[
				{ optionId: "two", score: 1000 },
				{ optionId: "six", score: 333 },
			],
		);
		// On top of 20 min: 22 min against 26 min, 1320 / 1560
		assert.deepEqual(
			rankCandidates(
				[
					{
						feature: "pickupEtaSeconds",
						weightPercent: 100,
						better: "lower",
						baseline: 1_200,
					},
				],
				twoAndSixMinutes,
			),
			[
				{ optionId: "two", score: 1000 },
				{ optionId: "six", score: 846 },
			],
		);
	});

	it("gives a best value of 0 the full weight, and without a baseline no other value any", () => {
		assert.deepEqual(
			rankCandidates(
				[{ feature: "price", weightPercent: 100, better: "lower" }],
				[
					candidate("free", 0, 0, 0),
					candidate("paid", 0, 500, 0),
					candidate("also-free", 0, 0, 0),
				],
			),
			[
				{ optionId: "free", score: 1000 },
				{ optionId: "also-free", score: 1000 },
				{ optionId: "paid", score: 0 },
			],
		);
	});

	it("supports higher-is-better criteria", () => {
		const result = rankCandidates(
			[{ feature: "reliability", weightPercent: 100, better: "higher" }],
			[
				{
					optionId: "standard",
					values: [{ feature: "reliability", value: 80 }],
				},
				{
					optionId: "premium",
					values: [{ feature: "reliability", value: 95 }],
				},
			],
		);

		// 80 / 95 of the best
		assert.deepEqual(result, [
			{ optionId: "premium", score: 1000 },
			{ optionId: "standard", score: 842 },
		]);
	});

	for (const better of ["lower", "higher"] as const) {
		for (const value of [1_500, 0]) {
			it(`gives equal values of ${value} full goodness when ${better} is better`, () => {
				const result = rankCandidates(
					[{ feature: "price", weightPercent: 100, better }],
					[
						{ optionId: "first", values: [{ feature: "price", value }] },
						{ optionId: "second", values: [{ feature: "price", value }] },
					],
				);

				assert.deepEqual(result, [
					{ optionId: "first", score: 1000 },
					{ optionId: "second", score: 1000 },
				]);
			});
		}
	}

	it("combines lower- and higher-is-better features in the same ranking", () => {
		const result = rankCandidates(
			[
				{ feature: "price", weightPercent: 40, better: "lower" },
				{ feature: "reliability", weightPercent: 60, better: "higher" },
			],
			[
				{
					optionId: "cheap",
					values: [
						{ feature: "price", value: 100 },
						{ feature: "reliability", value: 80 },
					],
				},
				{
					optionId: "reliable",
					values: [
						{ feature: "reliability", value: 100 },
						{ feature: "price", value: 200 },
					],
				},
				{
					optionId: "middle",
					values: [
						{ feature: "price", value: 150 },
						{ feature: "reliability", value: 90 },
					],
				},
			],
		);
		// cheap: 400 × 100/100 + 600 × 80/100; middle: 400 × 100/150 + 600 × 90/100;
		// reliable: 400 × 100/200 + 600 × 100/100
		assert.deepEqual(result, [
			{ optionId: "cheap", score: 880 },
			{ optionId: "middle", score: 807 },
			{ optionId: "reliable", score: 800 },
		]);
	});

	it("keeps a constant feature's weight while other features distinguish offers", () => {
		assert.deepEqual(
			rankCandidates(rideCriteria, [
				candidate("expensive", 120, 2_000, 600),
				candidate("cheap", 120, 1_000, 900),
			]),
			// cheap: 500 + 400 + 100 × 600/900; expensive: 500 + 400 × 1000/2000 + 100
			[
				{ optionId: "cheap", score: 967 },
				{ optionId: "expensive", score: 800 },
			],
		);
	});

	it("rounds scores before ordering ties by arrival instead of option ID", () => {
		const result = rankCandidates(
			[{ feature: "price", weightPercent: 100, better: "lower" }],
			[
				candidate("z-first", 0, 2_001, 0),
				candidate("a-second", 0, 2_002, 0),
				candidate("worst", 0, 10_000, 0),
				candidate("best", 0, 1_000, 0),
			],
		);
		// 1000 / 2001 and 1000 / 2002 both round to 500
		assert.deepEqual(result, [
			{ optionId: "best", score: 1000 },
			{ optionId: "z-first", score: 500 },
			{ optionId: "a-second", score: 500 },
			{ optionId: "worst", score: 100 },
		]);
	});

	it("rounds fractional weighted scores to the nearest integer", () => {
		assert.deepEqual(
			rankCandidates(
				[{ feature: "price", weightPercent: 100, better: "lower" }],
				[3, 4, 7, 9].map((price) => candidate(String(price), 0, price, 0)),
			),
			[
				{ optionId: "3", score: 1000 },
				{ optionId: "4", score: 750 },
				{ optionId: "7", score: 429 },
				{ optionId: "9", score: 333 },
			],
		);
	});

	it("ignores zero-weight and unselected features without mutating inputs", () => {
		const criteria: ScoringCriterion[] = [
			{ feature: "price", weightPercent: 100, better: "lower" },
			{ feature: "pickupEtaSeconds", weightPercent: 0, better: "lower" },
		];
		const candidates = [
			candidate("fast", 60, 200, 300),
			candidate("cheap", 300, 100, 900),
		];
		const before = structuredClone({ criteria, candidates });
		assert.deepEqual(rankCandidates(criteria, candidates), [
			{ optionId: "cheap", score: 1000 },
			{ optionId: "fast", score: 500 },
		]);
		assert.deepEqual({ criteria, candidates }, before);
	});

	it("moves a batch with negative values up to 0, and handles the safe-integer endpoints", () => {
		assert.deepEqual(
			rankCandidates(
				[{ feature: "value", weightPercent: 100, better: "higher" }],
				[Number.MIN_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER].map((value) => ({
					optionId: String(value),
					values: [{ feature: "value", value }],
				})),
			),
			[
				{ optionId: String(Number.MAX_SAFE_INTEGER), score: 1000 },
				{ optionId: "0", score: 500 },
				{ optionId: String(Number.MIN_SAFE_INTEGER), score: 0 },
			],
		);
	});

	it("returns an empty ranking when there are no candidates", () => {
		assert.deepEqual(rankCandidates(rideCriteria, []), []);
	});

	it("implements the asynchronous MatchingEngine contract", async () => {
		const engine = new WeightedRanking();
		const result = await engine.rank(rideCriteria, [
			candidate("only-offer", 120, 1_500, 600),
		]);

		assert.deepEqual(result, [{ optionId: "only-offer", score: 1000 }]);
	});

	it("normalizes by the sum of the configured weights", () => {
		const result = rankCandidates(
			[{ feature: "price", weightPercent: 40, better: "lower" }],
			[
				candidate("expensive", 120, 2_000, 600),
				candidate("cheaper", 120, 1_000, 600),
			],
		);

		assert.deepEqual(result, [
			{ optionId: "cheaper", score: 1000 },
			{ optionId: "expensive", score: 500 },
		]);
	});

	it("rejects criteria with no positive weight", () => {
		assert.throws(
			() =>
				rankCandidates(
					[{ feature: "price", weightPercent: 0, better: "lower" }],
					[{ optionId: "offer", values: [{ feature: "price", value: 100 }] }],
				),
			RankingInputError,
		);
	});

	it("rejects empty or duplicate criteria and invalid percentage weights", () => {
		const candidates = [candidate("offer", 120, 1_500, 600)];
		assert.throws(() => rankCandidates([], candidates), RankingInputError);
		assert.throws(
			() => rankCandidates([rideCriteria[0], rideCriteria[0]], candidates),
			/Duplicate scoring criterion/,
		);
		for (const weightPercent of [
			-1,
			101,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
		]) {
			assert.throws(
				() =>
					rankCandidates(
						[{ feature: "price", weightPercent, better: "lower" }],
						candidates,
					),
				RankingInputError,
			);
		}
	});

	it("rejects a baseline that is negative or no safe integer", () => {
		for (const baseline of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
			assert.throws(
				() =>
					rankCandidates(
						[
							{
								feature: "price",
								weightPercent: 100,
								better: "lower",
								baseline,
							},
						],
						[candidate("offer", 120, 1_500, 600)],
					),
				/Baseline for price/,
			);
		}
	});

	it("rejects non-integer or non-finite values and duplicate features", () => {
		for (const value of [
			1.5,
			Number.NaN,
			Number.NEGATIVE_INFINITY,
			Number.POSITIVE_INFINITY,
			Number.MAX_SAFE_INTEGER + 1,
		]) {
			assert.throws(
				() =>
					rankCandidates(rideCriteria, [candidate("invalid", 120, value, 600)]),
				/must be a safe integer/,
			);
		}
		const duplicate = candidate("duplicate", 120, 1_500, 600);
		duplicate.values.push({ feature: "price", value: 1_000 });
		assert.throws(
			() => rankCandidates(rideCriteria, [duplicate]),
			/duplicate feature price/,
		);
	});

	it("rejects invalid inputs through the asynchronous matching interface", async () => {
		await assert.rejects(
			new WeightedRanking().rank(rideCriteria, [
				{ optionId: "incomplete", values: [] },
			]),
			RankingInputError,
		);
	});

	it("rejects duplicate option IDs and missing required features", () => {
		assert.throws(
			() =>
				rankCandidates(rideCriteria, [
					candidate("duplicate", 120, 1_500, 600),
					candidate("duplicate", 180, 1_200, 700),
				]),
			/Duplicate candidate option ID/,
		);

		assert.throws(
			() =>
				rankCandidates(rideCriteria, [
					{
						optionId: "incomplete",
						values: [{ feature: "price", value: 1_500 }],
					},
				]),
			/missing feature pickupEtaSeconds/,
		);
	});
});
