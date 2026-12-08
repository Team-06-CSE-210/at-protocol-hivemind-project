import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_TASKS_CONFIG } from "../../../core/coordinator/config/tasks_config.js";
import {
	batchSize,
	batchTarget,
	canChangePhase,
	clampAnswerWindow,
	everyEligibleAgentAnswered,
	nextRoundAt,
	phaseAfterCollection,
	rankCandidates,
	respondBy,
	selectBy,
} from "../../../core/coordinator/library/task_rules.js";
import { isEndPhase } from "../../../core/protocol/interfaces/internal/task_phases.js";
import type {
	AgentStatus,
	Did,
} from "../../../core/protocol/interfaces/internal/types.js";
import { START, TAXI_ONE, TAXI_TWO } from "../fixtures.js";

// The lifecycle rules of task_lifecycle.md as functions.

const config = DEFAULT_TASKS_CONFIG;
const after = (durationMs: number) => new Date(START.getTime() + durationMs);

describe("task rules: phases", () => {
	test("only the changes task_lifecycle.md lists are allowed", () => {
		assert.equal(canChangePhase("collecting", "assigned"), true);
		assert.equal(canChangePhase("collecting", "failed"), true);
		assert.equal(canChangePhase("awaitingSelection", "expired"), true);
		assert.equal(canChangePhase("assigned", "cancelled"), true);
		assert.equal(canChangePhase("collecting", "completed"), false);
		assert.equal(canChangePhase("completed", "cancelled"), false);
		assert.equal(isEndPhase("noCoverage"), true);
		assert.equal(isEndPhase("assigned"), false);
	});

	test("collection leads to noOffers, a selection, or an assignment", () => {
		assert.equal(phaseAfterCollection("auto", 0), "noOffers");
		assert.equal(phaseAfterCollection("choose", 2), "awaitingSelection");
		assert.equal(phaseAfterCollection(undefined, 1), "assigned");
	});

	test("collection ends early only once every eligible agent answered", () => {
		const eligible = new Set([TAXI_ONE, TAXI_TWO]);
		assert.equal(
			everyEligibleAgentAnswered(eligible, new Set([TAXI_ONE])),
			false,
		);
		assert.equal(
			everyEligibleAgentAnswered(eligible, new Set([TAXI_TWO, TAXI_ONE])),
			true,
		);
		assert.equal(everyEligibleAgentAnswered(new Set(), new Set()), false);
	});
});

describe("task rules: deadlines", () => {
	test("respondBy uses the longest feed window, capped by maxWaitMs", () => {
		assert.deepEqual(
			respondBy(START, [5_000, 30_000], undefined, config),
			after(30_000),
		);
		assert.deepEqual(
			respondBy(START, [5_000, 30_000], 10_000, config),
			after(10_000),
		);
	});

	test("feed windows are kept within the coordinator's bounds", () => {
		assert.equal(clampAnswerWindow(10, config), config.minAnswerWindowMs);
		assert.equal(
			clampAnswerWindow(3_600_000, config),
			config.maxAnswerWindowMs,
		);
		assert.deepEqual(
			respondBy(START, [30_000], 1, config),
			after(config.minAnswerWindowMs),
		);
	});

	test("with assignment rounds, the answer window lasts longer than the wait for the next round", () => {
		// 10 s rounds, at least 1.5 of them; a requester's maxWaitMs still caps it
		assert.deepEqual(
			respondBy(START, [5_000], undefined, config),
			after(15_000),
		);
		assert.deepEqual(respondBy(START, [5_000], 8_000, config), after(8_000));
		assert.deepEqual(
			respondBy(START, [5_000], undefined, {
				...config,
				assignmentIntervalMs: 0,
			}),
			after(5_000),
		);
	});

	test("selectBy is the ranking time plus the selection window", () => {
		assert.deepEqual(selectBy(START, config), after(config.selectionWindowMs));
	});

	test("assignment rounds run at the multiples of the interval since 1970", () => {
		// START is a multiple of 10 s: its round is the next one, not START itself
		assert.deepEqual(nextRoundAt(START, 10_000), after(10_000));
		assert.deepEqual(nextRoundAt(after(3_250), 10_000), after(10_000));
		assert.deepEqual(nextRoundAt(after(9_999), 10_000), after(10_000));
		assert.deepEqual(nextRoundAt(after(10_000), 10_000), after(20_000));
	});
});

describe("task rules: pre-filtered dispatch", () => {
	const RIDE = "com.hivemind-network.mobility.ride";

	test("each batch asks the growth factor times as many agents as the one before", () => {
		assert.deepEqual(
			[1, 2, 3].map((batch) => batchTarget(RIDE, batch, config)),
			[20, 40, 80],
		);
		assert.equal(
			batchTarget(RIDE, 1, {
				...config,
				candidatesPerTaskType: { [RIDE]: 5 },
			}),
			5,
		);
	});

	test("past the budget a batch shrinks to its minimum, and never below what earlier batches asked", () => {
		assert.equal(batchSize(RIDE, 1, 0, 1_000, config), 20);
		assert.equal(batchSize(RIDE, 1, 0, 12, config), 12);
		assert.equal(batchSize(RIDE, 1, 0, 0, config), 10);
		assert.equal(batchSize(RIDE, 1, 0, -50, config), 10);
		assert.equal(batchSize(RIDE, 2, 20, 0, config), 20);
		assert.equal(batchSize(RIDE, 3, 20, 0, config), 40);
		assert.equal(batchSize(RIDE, 3, 40, 1_000, config), 80);
	});

	test("free agents that fit come first, best first, then those without a status", () => {
		const status = (
			operationalStatus: AgentStatus["operationalStatus"],
			distance: number,
		) =>
			({
				$type: "com.hivemind-network.agent.status",
				operationalStatus,
				position: { latE7: distance, lonE7: 0 },
				updatedAt: START.toISOString(),
			}) as AgentStatus;
		const agent = (name: string) => `did:plc:${name}` as Did;
		const ranked = rankCandidates(
			[
				{ agent: agent("far"), status: status("available", 900) },
				{ agent: agent("unknownb") },
				{ agent: agent("near"), status: status("available", 100) },
				{ agent: agent("busy"), status: status("busy", 0) },
				{ agent: agent("unfit"), status: status("available", -1) },
				{ agent: agent("unknowna") },
			],
			// A negative position stands for one that does not fit
			(known) =>
				(known.position?.latE7 ?? 0) < 0 ? undefined : known.position?.latE7,
		);
		assert.deepEqual(ranked, [
			agent("near"),
			agent("far"),
			agent("unknowna"),
			agent("unknownb"),
		]);
	});
});
