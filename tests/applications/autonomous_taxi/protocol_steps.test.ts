import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as hivemind from "../../../core/protocol/generated/com/hivemind-network.js";
import type { ObservedRecord } from "../../../core/protocol/interfaces/internal/protocol_log.js";
import type {
	Nsid,
	SpaceRef,
} from "../../../core/protocol/interfaces/internal/types.js";
import {
	RepeatedStates,
	stepOf,
} from "../../../demo/autonomous_taxi/protocol_steps.js";
import {
	COORDINATOR,
	LITTLE_ITALY,
	TAXI_ONE,
	TAXI_TWO,
	taskIdFor,
} from "../../coordinator/fixtures.js";

// The protocol log in words: how the steps read the coordinator's calls for offers and its task
// states. Pure functions, no network.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Fixtures
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const TASK = taskIdFor("ride");
const AT = "2026-12-08T15:27:02.000Z";
const LATER = "2026-12-08T15:27:10.000Z";
const FEED_SPACE = "at:space/did:plc:owner/feed/downtown" as SpaceRef;
const TASK_SPACE = "at:space/did:plc:coordinator/task/ride" as SpaceRef;
const DISPATCH = hivemind.coordinator.dispatch.$nsid;
const TASK_STATE = hivemind.coordinator.taskState.$nsid;

const NAMES = {
	nameOf: (did: string) =>
		({ [TAXI_ONE]: "Taxi 1", [TAXI_TWO]: "Taxi 2" })[did] ?? did,
	zoneNameOf: (space: string) =>
		space === FEED_SPACE ? "Downtown San Diego" : undefined,
};

function seen(
	collection: Nsid,
	record: object,
	more: Partial<ObservedRecord> = {},
): ObservedRecord {
	return {
		type: "record",
		observedAt: AT,
		place: "feed",
		space: FEED_SPACE,
		action: "update",
		author: COORDINATOR,
		collection,
		rkey: "self",
		taskId: TASK,
		record,
		...more,
	};
}

// The call for offers in the downtown feed, with what the coordinator wrote into it since
function dispatch(more: object = {}): ObservedRecord {
	return seen(DISPATCH, {
		$type: DISPATCH,
		taskId: TASK,
		payload: {
			$type: "com.hivemind-network.mobility.ride#request",
			pickup: LITTLE_ITALY,
			dropoff: LITTLE_ITALY,
			passengers: 1,
		},
		respondBy: AT,
		createdAt: AT,
		...more,
	});
}

function taskState(phase: string, respondBy = AT): ObservedRecord {
	return seen(
		TASK_STATE,
		{ $type: TASK_STATE, phase, respondBy, updatedAt: AT },
		{ place: "task", space: TASK_SPACE },
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("calls for offers", () => {
	test("asking for precise offers names the taxis asked", () => {
		const step = stepOf(
			dispatch({ refine: { agents: [TAXI_ONE, TAXI_TWO], respondBy: LATER } }),
			NAMES,
		);
		assert.equal(
			step?.summary,
			"asked Taxi 1, Taxi 2 for a precise offer in Downtown San Diego",
		);
	});

	test("naming the winner closes the call, though it still names the taxis asked", () => {
		const step = stepOf(
			dispatch({
				refine: { agents: [TAXI_ONE, TAXI_TWO], respondBy: LATER },
				assignedAgent: TAXI_ONE,
			}),
			NAMES,
		);
		assert.equal(
			step?.summary,
			"closed the call for offers in Downtown San Diego: assigned to Taxi 1",
		);
	});
});

describe("RepeatedStates", () => {
	test("a task state written again unchanged repeats; a changed one does not", () => {
		const repeated = new RepeatedStates();
		assert.equal(repeated.repeats(taskState("collecting")), false);
		assert.equal(repeated.repeats(taskState("collecting")), true);
		assert.equal(repeated.repeats(taskState("collecting", LATER)), false);
		assert.equal(repeated.repeats(taskState("assigned")), false);
	});

	test("other records never repeat", () => {
		const repeated = new RepeatedStates();
		const call = dispatch();
		assert.equal(repeated.repeats(call), false);
		assert.equal(repeated.repeats(call), false);
	});

	test("remembers only the newest tasks", () => {
		const repeated = new RepeatedStates(1);
		const other = {
			...taskState("collecting"),
			space: "at:space/did:plc:coordinator/task/other" as SpaceRef,
		};
		repeated.repeats(taskState("collecting"));
		repeated.repeats(other);
		// The first task was forgotten: its state counts as new again
		assert.equal(repeated.repeats(taskState("collecting")), false);
	});
});
