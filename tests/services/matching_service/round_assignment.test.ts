import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
	RoundTask,
	ScoringCriterion,
} from "../../../core/protocol/interfaces/internal/types.js";
import { RankingInputError } from "../../../services/matching_service/relative_scoring.js";
import {
	assignRoundTasks,
	cheapestAssignment,
} from "../../../services/matching_service/round_assignment.js";
import { WeightedRanking } from "../../../services/matching_service/weighted_ranking.js";

// The matching of an assignment round (ADR-012): as many tasks served as possible, each agent
// once, and among those plans the one whose offers score best together, each against the best
// offer of its own task (ADR-021).

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Fixtures
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The ride's criteria: pickup ETA 50 %, price 40 %, trip time 10 %
const CRITERIA: ScoringCriterion[] = [
	{ feature: "pickupEtaSeconds", weightPercent: 50, better: "lower" },
	{ feature: "price", weightPercent: 40, better: "lower" },
	{ feature: "tripDurationSeconds", weightPercent: 10, better: "lower" },
];

// A candidate whose only difference to the others is its pickup time; agent: a short name
function offer(optionId: string, agent: string, pickupEtaSeconds: number) {
	return {
		optionId,
		agent: `did:example:${agent}` as const,
		values: [
			{ feature: "pickupEtaSeconds", value: pickupEtaSeconds },
			{ feature: "price", value: 1_500 },
			{ feature: "tripDurationSeconds", value: 600 },
		],
	};
}

function planOf(tasks: RoundTask[]): Record<string, string> {
	return Object.fromEntries(
		assignRoundTasks(CRITERIA, tasks).map(({ taskId, optionId }) => [
			taskId,
			optionId,
		]),
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("round assignment", () => {
	test("spreads the agents so the round does best together, not the first task alone", () => {
		// Greedy, task a takes agent one (60 s) and task b gets agent two (600 s); the round gives
		// a agent two (70 s) and b agent one (65 s)
		const plan = planOf([
			{
				taskId: "a",
				candidates: [offer("a1", "one", 60), offer("a2", "two", 70)],
			},
			{
				taskId: "b",
				candidates: [offer("b1", "one", 65), offer("b2", "two", 600)],
			},
		]);
		assert.deepEqual(plan, { a: "a2", b: "b1" });
	});

	test("serves as many tasks as possible before it looks at scores", () => {
		// Task b has only agent one. Agent one is far better for a, but then b would go unserved
		const plan = planOf([
			{
				taskId: "a",
				candidates: [offer("a1", "one", 30), offer("a2", "two", 900)],
			},
			{ taskId: "b", candidates: [offer("b1", "one", 900)] },
		]);
		assert.deepEqual(plan, { a: "a2", b: "b1" });
	});

	test("takes a fallback offer only where it serves one more task", () => {
		// Both tasks asked agent one for a precise offer; agent two's quick offers are fallbacks.
		// Served by agent two, task a lets agent one serve b
		const fallback = (optionId: string, agent: string, seconds: number) => ({
			...offer(optionId, agent, seconds),
			fallback: true,
		});
		const both = planOf([
			{
				taskId: "a",
				candidates: [offer("a1", "one", 60), fallback("a2", "two", 90)],
			},
			{ taskId: "b", candidates: [offer("b1", "one", 65)] },
		]);
		assert.deepEqual(both, { a: "a2", b: "b1" });

		// Alone, a task keeps the offer that counts, though the fallback scores far better
		const alone = planOf([
			{
				taskId: "a",
				candidates: [offer("a1", "one", 900), fallback("a2", "two", 30)],
			},
		]);
		assert.deepEqual(alone, { a: "a1" });

		// Among plans that serve as many tasks, the one with fewer fallbacks wins over better
		// scores: a takes agent one and b agent three (900 s each), not a's fallback (30 s) to
		// leave agent one's 30 s to b
		const fewer = planOf([
			{
				taskId: "a",
				candidates: [offer("a1", "one", 900), fallback("a2", "two", 30)],
			},
			{
				taskId: "b",
				candidates: [
					offer("b1", "one", 30),
					offer("b2", "three", 900),
					fallback("b3", "four", 30),
				],
			},
		]);
		assert.deepEqual(fewer, { a: "a1", b: "b2" });
	});

	test("serves the most tasks, then with the fewest fallbacks, on random rounds", () => {
		let state = 54_321;
		const random = () => {
			state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
			return state / 2_147_483_648;
		};
		const agents = ["one", "two", "three", "four"];
		for (let round = 0; round < 100; round++) {
			const tasks: RoundTask[] = Array.from(
				{ length: 1 + Math.floor(random() * 4) },
				(_, task) => ({
					taskId: `t${task}`,
					candidates: agents
						.filter(() => random() < 0.5)
						.map((agent) => ({
							...offer(`t${task}${agent}`, agent, Math.floor(random() * 900)),
							...(random() < 0.4 ? { fallback: true } : {}),
						})),
				}),
			);
			const plan = assignRoundTasks(CRITERIA, tasks);
			const picked = plan.map(({ taskId, optionId }) =>
				tasks
					.find((task) => task.taskId === taskId)
					?.candidates.find((candidate) => candidate.optionId === optionId),
			);
			assert.equal(
				new Set(picked.map((candidate) => candidate?.agent)).size,
				picked.length,
				"no agent twice",
			);
			assert.deepEqual(
				[
					plan.length,
					picked.filter((candidate) => candidate?.fallback === true).length,
				],
				bestTiers(tasks),
				`round ${round}`,
			);
		}
	});

	test("leaves a task out when every one of its agents serves another task", () => {
		const plan = planOf([
			{ taskId: "a", candidates: [offer("a1", "one", 60)] },
			{ taskId: "b", candidates: [offer("b1", "one", 120)] },
			{ taskId: "c", candidates: [] },
		]);
		assert.deepEqual(plan, { a: "a1" });
	});

	test("keeps each task's own order between offers that score the same", () => {
		const plan = planOf([
			{
				taskId: "a",
				candidates: [offer("a1", "one", 60), offer("a2", "two", 60)],
			},
		]);
		assert.deepEqual(plan, { a: "a1" });
	});

	test("scores each offer against the best of its own task", () => {
		// Agent one is the best offer of both tasks. For a, agent two is nearly as good (61 s
		// against 60 s); for b it is three times as far (900 s against 300 s): b keeps agent one
		const plan = planOf([
			{
				taskId: "a",
				candidates: [offer("a1", "one", 60), offer("a2", "two", 61)],
			},
			{
				taskId: "b",
				candidates: [offer("b1", "one", 300), offer("b2", "two", 900)],
			},
		]);
		assert.deepEqual(plan, { a: "a2", b: "b1" });
	});

	test("a task whose offers are all far away counts as much as one with a taxi nearby", () => {
		// Task a has agents at 60 s and 120 s, task b at 3000 s and 3600 s. Measured against the
		// round's best offer (60 s), b's two offers would both look poor and nearly alike, and a
		// would keep its nearest. Each against its own best, on top of the ride's baseline of
		// 20 min: a loses 60 s (1260 / 1320), b would lose 600 s (4200 / 4800), so b gets agent one
		const withBaseline: ScoringCriterion[] = [
			{ ...CRITERIA[0], baseline: 1_200 },
			CRITERIA[1],
			CRITERIA[2],
		];
		const plan = Object.fromEntries(
			assignRoundTasks(withBaseline, [
				{
					taskId: "a",
					candidates: [offer("a1", "one", 60), offer("a2", "two", 120)],
				},
				{
					taskId: "b",
					candidates: [offer("b1", "one", 3_000), offer("b2", "two", 3_600)],
				},
			]).map(({ taskId, optionId }) => [taskId, optionId]),
		);
		assert.deepEqual(plan, { a: "a2", b: "b1" });
	});

	test("an empty round assigns nothing", () => {
		assert.deepEqual(assignRoundTasks(CRITERIA, []), []);
		assert.deepEqual(
			assignRoundTasks(CRITERIA, [{ taskId: "a", candidates: [] }]),
			[],
		);
	});

	test("refuses a task given twice, an agent twice in one task, and criteria it cannot score", () => {
		assert.throws(
			() =>
				assignRoundTasks(CRITERIA, [
					{ taskId: "a", candidates: [] },
					{ taskId: "a", candidates: [] },
				]),
			RankingInputError,
		);
		assert.throws(
			() =>
				assignRoundTasks(CRITERIA, [
					{
						taskId: "a",
						candidates: [offer("a1", "one", 60), offer("a2", "one", 70)],
					},
				]),
			RankingInputError,
		);
		assert.throws(
			() =>
				assignRoundTasks(
					[],
					[{ taskId: "a", candidates: [offer("a1", "one", 60)] }],
				),
			RankingInputError,
		);
	});

	test("WeightedRanking serves rounds through the matching engine interface", async () => {
		const assignments = await new WeightedRanking().assignRound(CRITERIA, [
			{ taskId: "a", candidates: [offer("a1", "one", 60)] },
		]);
		assert.deepEqual(assignments, [{ taskId: "a", optionId: "a1" }]);
	});
});

describe("cheapest assignment (Hungarian algorithm)", () => {
	test("finds the cheapest of all pairings of a square matrix", () => {
		// A worked example: the optimum 5 (rows to columns 1, 0, 2) beats every greedy choice
		const columns = cheapestAssignment(
			[
				[4, 1, 3],
				[2, 0, 5],
				[3, 2, 2],
			],
			3,
		);
		assert.deepEqual(columns, [1, 0, 2]);
	});

	test("leaves the costly columns of a wide matrix unused", () => {
		const columns = cheapestAssignment(
			[
				[9, 1, 9, 9],
				[9, 9, 9, 2],
			],
			4,
		);
		assert.deepEqual(columns, [1, 3]);
	});

	test("matches brute force on random matrices", () => {
		// A repeatable stand-in for Math.random
		let state = 12_345;
		const random = () => {
			state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
			return state / 2_147_483_648;
		};
		for (let round = 0; round < 50; round++) {
			const rows = 1 + Math.floor(random() * 4);
			const columnCount = rows + Math.floor(random() * 3);
			const costs = Array.from({ length: rows }, () =>
				Array.from({ length: columnCount }, () => Math.floor(random() * 20)),
			);
			const found = cheapestAssignment(costs, columnCount);
			const total = found.reduce(
				(sum, column, row) => sum + costs[row][column],
				0,
			);
			assert.equal(new Set(found).size, rows, "no column twice");
			assert.equal(total, bruteForce(costs, columnCount), `round ${round}`);
		}
	});
});

// Over every plan (each task one of its candidates or none, each agent once): the most tasks
// served, and the fewest fallbacks among the plans that serve that many
function bestTiers(tasks: RoundTask[]): [number, number] {
	const best = (index: number, used: Set<string>): [number, number] => {
		if (index === tasks.length) {
			return [0, 0];
		}
		let top = best(index + 1, used);
		for (const { agent, fallback } of tasks[index].candidates) {
			if (used.has(agent)) {
				continue;
			}
			used.add(agent);
			const [served, fallbacks] = best(index + 1, used);
			used.delete(agent);
			const tiers: [number, number] = [
				served + 1,
				fallbacks + (fallback === true ? 1 : 0),
			];
			if (tiers[0] > top[0] || (tiers[0] === top[0] && tiers[1] < top[1])) {
				top = tiers;
			}
		}
		return top;
	};
	return best(0, new Set());
}

// The cheapest total over every way to give each row its own column
function bruteForce(costs: number[][], columnCount: number): number {
	const best = (row: number, used: Set<number>): number => {
		if (row === costs.length) {
			return 0;
		}
		let cheapest = Number.POSITIVE_INFINITY;
		for (let column = 0; column < columnCount; column++) {
			if (!used.has(column)) {
				used.add(column);
				cheapest = Math.min(cheapest, costs[row][column] + best(row + 1, used));
				used.delete(column);
			}
		}
		return cheapest;
	};
	return best(0, new Set());
}
