import type {
	RoundAssignment,
	RoundTask,
	ScoringCriterion,
} from "../../core/protocol/interfaces/internal/types.js";
import {
	calculateReferences,
	calculateScore,
	MAX_SCORE,
	RankingInputError,
	validateCandidates,
	validateCriteria,
} from "./relative_scoring.js";

// The matching of an assignment round (ADR-012, MatchingEngine.assignRound): which offer each of
// the round's tasks gets, each agent at most once. First as many tasks as possible get an offer;
// among the plans that serve that many, the one with the fewest fallback offers (ADR-013: quick
// offers of agents not asked for precise ones); among those, the one whose offers score best
// together.
//
// Scores are those of one task's ranking (relative_scoring.ts): each offer against the best
// offer of its own task. The round takes the plan whose scores add up highest, so an agent goes
// where it is the better offer by the wider margin, and a task whose offers are all far away
// still gets its nearest (ADR-021).
//
// Solved exactly as an assignment problem: tasks are rows, agents and one way out per task are
// columns, the cost of a pair is 1 - score / 1000, plus a fixed cost for a fallback offer. Each
// tier costs more than everything below it can add up to, so the tiers decide in order. The
// Hungarian algorithm (Kuhn 1955, Naval
// Research Logistics Quarterly 2; Munkres 1957, Journal of SIAM 5), in its O(n²·m) form with
// potentials (cp-algorithms.com, "Hungarian algorithm for solving the assignment problem"):
// 200 tasks and 200 agents take a few milliseconds.
// Used by: weighted_ranking.ts (WeightedRanking.assignRound)

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Added for each place down a task's own ranking, so that equal round scores keep the order the
// task ranked its offers in; far below one score point (1 / 1000)
const RANK_TIE_BREAK = 1e-7;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Round assignment
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// One offer for as many tasks as possible, each agent once, best together
// -> a task's candidates come in its own ranked order, best first; that order breaks ties
// -> a task without an assignment in the result is left without an offer: its candidates' agents
//    serve other tasks
// -> throws RankingInputError for criteria or candidates it cannot score, a task ID given twice,
//    or an agent with two candidates in one task
export function assignRoundTasks(
	criteria: ScoringCriterion[],
	tasks: RoundTask[],
): RoundAssignment[] {
	const totalWeight = validateCriteria(criteria);

	// 1. Every task's candidates, checked as one task's are
	const taskIds = new Set<string>();
	const checked = tasks.map((task) => {
		if (taskIds.has(task.taskId)) {
			throw new RankingInputError(`Duplicate task ID ${task.taskId}`);
		}
		taskIds.add(task.taskId);
		const agents = new Set<string>();
		for (const { agent } of task.candidates) {
			if (agents.has(agent)) {
				throw new RankingInputError(
					`Task ${task.taskId} has two candidates of agent ${agent}`,
				);
			}
			agents.add(agent);
		}
		const candidates = task.candidates.map(({ optionId, values }) => ({
			optionId,
			values,
		}));
		return { task, values: validateCandidates(criteria, candidates) };
	});
	if (checked.every(({ values }) => values.length === 0)) {
		return [];
	}

	// 2. Columns: every agent of the round, then one way out per task. The score costs of a plan
	//    add up to less than one per task (each at most about 1). A fallback offer costs more than
	//    that on top, so among plans that serve as many tasks the fewest fallbacks win. Leaving a
	//    task without an offer costs more than all offers of any plan together, fallbacks
	//    included, so the plan that serves the most tasks always wins. A task and an agent without
	//    an offer cost more still; as a way out is always free, more is enough
	const agentColumns = new Map<string, number>();
	for (const { task } of checked) {
		for (const { agent } of task.candidates) {
			if (!agentColumns.has(agent)) {
				agentColumns.set(agent, agentColumns.size);
			}
		}
	}
	const columnCount = agentColumns.size + tasks.length;
	const fallbackCost = tasks.length + 1;
	const unservedCost = tasks.length * (fallbackCost + 1) + 1;
	const impossibleCost = 2 * unservedCost;
	const costs = checked.map(({ task, values }) => {
		const row = new Array<number>(columnCount).fill(impossibleCost);
		for (let column = agentColumns.size; column < columnCount; column++) {
			row[column] = unservedCost;
		}
		// Each offer against the best of its own task, as the task's ranking scores it
		const references = calculateReferences(criteria, values);
		for (const [index, candidate] of values.entries()) {
			const score = calculateScore(
				criteria,
				candidate.values,
				references,
				totalWeight,
			);
			const { agent, fallback } = task.candidates[index];
			const column = agentColumns.get(agent) as number;
			row[column] =
				1 -
				score / MAX_SCORE +
				index * RANK_TIE_BREAK +
				(fallback === true ? fallbackCost : 0);
		}
		return row;
	});

	// 3. The cheapest plan, and the offer each served task gets in it
	const columnOfRow = cheapestAssignment(costs, columnCount);
	return checked.flatMap(({ task }, row) => {
		const column = columnOfRow[row];
		const candidate = task.candidates.find(
			({ agent }) => agentColumns.get(agent) === column,
		);
		return candidate === undefined
			? []
			: [{ taskId: task.taskId, optionId: candidate.optionId }];
	});
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Hungarian algorithm
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The column for every row such that no two rows share a column and the summed cost is lowest.
// costs: rows × columnCount, with at least as many columns as rows. Row and column potentials (u,
// v) keep every reduced cost costs[i][j] - u[i] - v[j] at or above 0; each row joins along the
// cheapest augmenting path. Indices 1-based inside, as in the reference; column 0 is the root
export function cheapestAssignment(
	costs: number[][],
	columnCount: number,
): number[] {
	const rowCount = costs.length;
	const rowPotential = new Float64Array(rowCount + 1);
	const columnPotential = new Float64Array(columnCount + 1);
	// The row each column is matched to (0: none), and the previous column on the augmenting path
	const rowOfColumn = new Int32Array(columnCount + 1);
	const previousColumn = new Int32Array(columnCount + 1);

	for (let row = 1; row <= rowCount; row++) {
		rowOfColumn[0] = row;
		let column = 0;
		const slack = new Float64Array(columnCount + 1).fill(
			Number.POSITIVE_INFINITY,
		);
		const visited = new Uint8Array(columnCount + 1);
		// Grow the tree of tight edges until it reaches a free column
		do {
			visited[column] = 1;
			const currentRow = rowOfColumn[column];
			let delta = Number.POSITIVE_INFINITY;
			let nextColumn = 0;
			for (let candidate = 1; candidate <= columnCount; candidate++) {
				if (visited[candidate]) {
					continue;
				}
				const reduced =
					costs[currentRow - 1][candidate - 1] -
					rowPotential[currentRow] -
					columnPotential[candidate];
				if (reduced < slack[candidate]) {
					slack[candidate] = reduced;
					previousColumn[candidate] = column;
				}
				if (slack[candidate] < delta) {
					delta = slack[candidate];
					nextColumn = candidate;
				}
			}
			for (let other = 0; other <= columnCount; other++) {
				if (visited[other]) {
					rowPotential[rowOfColumn[other]] += delta;
					columnPotential[other] -= delta;
				} else {
					slack[other] -= delta;
				}
			}
			column = nextColumn;
		} while (rowOfColumn[column] !== 0);
		// Flip the matching along the path back to the root
		do {
			const previous = previousColumn[column];
			rowOfColumn[column] = rowOfColumn[previous];
			column = previous;
		} while (column !== 0);
	}

	const columnOfRow = new Array<number>(rowCount).fill(-1);
	for (let column = 1; column <= columnCount; column++) {
		if (rowOfColumn[column] !== 0) {
			columnOfRow[rowOfColumn[column] - 1] = column - 1;
		}
	}
	return columnOfRow;
}
