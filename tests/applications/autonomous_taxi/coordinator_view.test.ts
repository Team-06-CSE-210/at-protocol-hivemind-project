import assert from "node:assert/strict";
import { test } from "node:test";
import * as hivemind from "../../../core/protocol/generated/com/hivemind-network.js";
import type {
	ObservedRecord,
	ProtocolLogEntry,
} from "../../../core/protocol/interfaces/internal/protocol_log.js";
import type {
	Did,
	Nsid,
	SpaceRef,
} from "../../../core/protocol/interfaces/internal/types.js";
import { CoordinatorView } from "../../../demo/autonomous_taxi/coordinator_view.js";
import type {
	CoordinatorTask,
	TaxiStatus,
} from "../../../demo/autonomous_taxi/demo_events.js";
import type { RequestOutcome } from "../../../demo/autonomous_taxi/request_monitor.js";
import {
	BALBOA_PARK,
	COORDINATOR,
	DOWNTOWN_FEED,
	decline,
	LITTLE_ITALY,
	RIDER,
	rideOffer,
	TAXI_ONE,
	TAXI_TWO,
	taskIdFor,
} from "../../coordinator/fixtures.js";

// The coordinator's view of the demo, fed the protocol log by hand: which zones a task went to,
// the answers it got, and what each taxi is doing, from the records alone.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Fixtures
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const TASK = taskIdFor("ride");
const AT = "2026-11-19T12:00:00.000Z";
const FEED_SPACE = "downtown feed space" as SpaceRef;

const OFFER = hivemind.agent.offer.$nsid;
const PROGRESS = hivemind.agent.progress.$nsid;
const DISPATCH = hivemind.coordinator.dispatch.$nsid;
const TASK_STATE = hivemind.coordinator.taskState.$nsid;
const ASSIGNMENT = hivemind.coordinator.assignment.$nsid;

// A record of the task as the observer logs it
function seen(
	author: Did,
	collection: Nsid,
	record: object | undefined,
	more: Partial<ObservedRecord> = {},
): ObservedRecord {
	return {
		type: "record",
		observedAt: AT,
		place: "task",
		action: "create",
		author,
		collection,
		rkey: "self",
		taskId: TASK,
		...(record === undefined ? {} : { record }),
		...more,
	};
}

// The task's state; with the search batch under way, as the coordinator publishes it (ADR-017)
function taskState(phase: string, searchBatch?: number): ObservedRecord {
	return seen(COORDINATOR, TASK_STATE, {
		$type: TASK_STATE,
		phase,
		updatedAt: AT,
		...(searchBatch === undefined
			? {}
			: { search: { batch: searchBatch, batches: 3, candidates: 20 } }),
	});
}

function progress(agent: Did, status: string): ObservedRecord {
	return seen(agent, PROGRESS, { $type: PROGRESS, status, createdAt: AT });
}

// The coordinator's assignment of the task to an agent; the view reads it, it does not verify it
function assignment(agent: Did): ObservedRecord {
	return seen(COORDINATOR, ASSIGNMENT, {
		$type: ASSIGNMENT,
		taskId: TASK,
		agent,
		requester: RIDER,
		request: {
			$type: "com.hivemind-network.mobility.ride#request",
			pickup: LITTLE_ITALY,
			dropoff: BALBOA_PARK,
			passengers: 1,
		},
		terms: rideOffer(TASK, 120).payload,
		issuedAt: AT,
		attestation: {
			keyId: `${COORDINATOR}#atproto`,
			signature: new Uint8Array(64),
		},
	});
}

// A view, and what it reported: the task as last seen, each taxi's statuses in order, and the
// agents assigned
function watch() {
	const seenBy = {
		task: undefined as CoordinatorTask | undefined,
		statuses: [] as [string, TaxiStatus][],
		completed: [] as [string, number][],
		outcomes: [] as RequestOutcome[],
		over: [] as [string, string][],
	};
	const view = new CoordinatorView({
		zoneOfSpace: (space) => (space === FEED_SPACE ? DOWNTOWN_FEED : undefined),
		onTask: (task) => {
			seenBy.task = task;
		},
		onRideCompleted: (agent, fareMinor) =>
			seenBy.completed.push([agent, fareMinor]),
		onOutcome: (outcome) => seenBy.outcomes.push(outcome),
		onTaxiStatus: (did, status) => seenBy.statuses.push([did, status]),
		onRideOver: (taskId, agent) => seenBy.over.push([taskId, agent]),
	});
	const observe = (...entries: ProtocolLogEntry[]) => {
		for (const entry of entries) {
			view.observe(entry);
		}
	};
	return { view, seenBy, observe };
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

test("the fixture's assignment is one the lexicon takes", () => {
	const parsed = hivemind.coordinator.assignment.main.safeParse(
		assignment(TAXI_ONE).record,
	);
	assert.equal(parsed.success, true);
});

test("a call for offers adds the zone of its feed space, once", () => {
	const { seenBy, observe } = watch();
	const dispatch = { $type: DISPATCH };
	observe(
		seen(COORDINATOR, DISPATCH, dispatch, { place: "feed", space: FEED_SPACE }),
		seen(COORDINATOR, DISPATCH, dispatch, { place: "feed", space: FEED_SPACE }),
		// A space no zone of the demo belongs to
		seen(COORDINATOR, DISPATCH, dispatch, {
			place: "feed",
			space: "another space" as SpaceRef,
		}),
	);

	assert.deepEqual(seenBy.task?.dispatchedZones, [DOWNTOWN_FEED]);
	// A call that names no one in particular: every taxi of the zone may answer
	assert.equal(seenBy.task?.candidates, undefined);
});

test("the taxis a call names grow with each wider batch", () => {
	const { seenBy, observe } = watch();
	const feed = { place: "feed", space: FEED_SPACE } as const;
	observe(
		seen(
			COORDINATOR,
			DISPATCH,
			{ $type: DISPATCH, candidates: [TAXI_ONE] },
			feed,
		),
		seen(
			COORDINATOR,
			DISPATCH,
			{ $type: DISPATCH, candidates: [TAXI_ONE, TAXI_TWO] },
			{ ...feed, action: "update" },
		),
	);
	assert.deepEqual(seenBy.task?.candidates, [TAXI_ONE, TAXI_TWO]);
	assert.deepEqual(seenBy.task?.dispatchedZones, [DOWNTOWN_FEED]);
});

test("an accept puts the taxi's offer out with its terms, a decline leaves the taxi free", () => {
	const { seenBy, observe } = watch();
	observe(
		seen(TAXI_ONE, OFFER, rideOffer(TASK, 120)),
		seen(TAXI_TWO, OFFER, decline(TASK)),
	);

	assert.deepEqual(seenBy.statuses, [[TAXI_ONE, "offered"]]);
	assert.deepEqual(seenBy.task?.offers, [
		{
			agent: TAXI_ONE,
			decision: "accept",
			pickupEtaSeconds: 120,
			priceMinor: 1_450,
			currency: "USD",
		},
		{ agent: TAXI_TWO, decision: "decline", declineReason: "busy" },
	]);
});

test("a changed answer replaces the taxi's earlier one, a withdrawn one frees it", () => {
	const { seenBy, observe } = watch();
	observe(
		seen(TAXI_ONE, OFFER, rideOffer(TASK, 120)),
		seen(TAXI_ONE, OFFER, rideOffer(TASK, 90), { action: "update" }),
	);
	assert.deepEqual(
		seenBy.task?.offers.map(({ pickupEtaSeconds }) => pickupEtaSeconds),
		[90],
	);

	observe(seen(TAXI_ONE, OFFER, undefined, { action: "delete" }));
	assert.deepEqual(seenBy.task?.offers, []);
	assert.deepEqual(seenBy.statuses, [
		[TAXI_ONE, "offered"],
		[TAXI_ONE, "idle"],
	]);
});

test("the assignment makes one taxi assigned and frees the others that offered", () => {
	const { seenBy, observe } = watch();
	observe(
		seen(TAXI_ONE, OFFER, rideOffer(TASK, 120)),
		seen(TAXI_TWO, OFFER, rideOffer(TASK, 300)),
		assignment(TAXI_ONE),
		taskState("assigned"),
	);

	// Assigned is not completed: nothing to pay for yet
	assert.deepEqual(seenBy.completed, []);
	assert.equal(seenBy.task?.assignedAgent, TAXI_ONE);
	assert.equal(seenBy.task?.phase, "assigned");
	assert.deepEqual(seenBy.statuses, [
		[TAXI_ONE, "offered"],
		[TAXI_TWO, "offered"],
		[TAXI_ONE, "assigned"],
		[TAXI_TWO, "idle"],
	]);
});

// With a crowd, the demo's log leaves the offer intake out: a ride in choose mode still shows the
// options ranked for its rider, an answer read as well is not shown twice
test("the options a task state ranks become offers where the answers were not read", () => {
	const { seenBy, observe } = watch();
	const terms = (etaSeconds: number) => rideOffer(TASK, etaSeconds).payload;
	observe(
		seen(TAXI_TWO, OFFER, rideOffer(TASK, 300)),
		seen(COORDINATOR, TASK_STATE, {
			$type: TASK_STATE,
			phase: "awaitingSelection",
			options: [
				{ optionId: "a", agent: TAXI_ONE, score: 900, terms: terms(120) },
				{ optionId: "b", agent: TAXI_TWO, score: 500, terms: terms(300) },
			],
			updatedAt: AT,
		}),
	);
	assert.deepEqual(
		seenBy.task?.offers.map(({ agent, pickupEtaSeconds }) => [
			agent,
			pickupEtaSeconds,
		]),
		[
			[TAXI_TWO, 300],
			[TAXI_ONE, 120],
		],
	);

	observe(assignment(TAXI_ONE), taskState("assigned"));
	assert.deepEqual(seenBy.statuses, [
		[TAXI_TWO, "offered"],
		[TAXI_ONE, "offered"],
		[TAXI_ONE, "assigned"],
		[TAXI_TWO, "idle"],
	]);
});

test("the assigned taxi's reports say what it does, and its last one frees it", () => {
	const { seenBy, observe } = watch();
	observe(
		assignment(TAXI_ONE),
		progress(TAXI_ONE, "accepted"),
		progress(TAXI_ONE, "enRoute"),
		progress(TAXI_ONE, "arrived"),
		progress(TAXI_ONE, "inProgress"),
		progress(TAXI_ONE, "completed"),
	);

	// "accepted" is the assigned taxi still: no change
	assert.deepEqual(
		seenBy.statuses.map(([, status]) => status),
		["assigned", "enRoute", "arrived", "inProgress", "idle"],
	);
	// The taxi finished the ride itself: nothing to end
	observe(taskState("completed"));
	assert.deepEqual(seenBy.over, []);
});

test("a completed ride is reported once, at the fare of its assignment's terms", () => {
	const { seenBy, observe } = watch();
	observe(
		assignment(TAXI_ONE),
		taskState("assigned"),
		progress(TAXI_ONE, "completed"),
	);
	assert.deepEqual(seenBy.completed, []);

	// The task's end counts, and a repeated end record does not count again
	observe(taskState("completed"), taskState("completed"));
	assert.deepEqual(seenBy.completed, [[TAXI_ONE, 1_450]]);
});

test("an assigned request is an outcome once, after the search its latest state named", () => {
	const { seenBy, observe } = watch();
	observe(taskState("collecting", 1), taskState("collecting", 2));
	assert.deepEqual(seenBy.outcomes, []);

	// The coordinator's assigned state names no search: the one collected in counts. A later
	// state that names one again changes nothing
	observe(
		assignment(TAXI_ONE),
		taskState("assigned"),
		taskState("assigned"),
		taskState("completed", 1),
	);
	assert.deepEqual(seenBy.outcomes, [{ assigned: true, search: 2 }]);
});

test("a request assigned after its first search, or with no search named at all, counts as the first", () => {
	const { seenBy, observe } = watch();
	observe(
		taskState("collecting", 1),
		assignment(TAXI_ONE),
		taskState("assigned"),
	);
	assert.deepEqual(seenBy.outcomes, [{ assigned: true, search: 1 }]);

	const other = watch();
	other.observe(assignment(TAXI_ONE), taskState("assigned"));
	assert.deepEqual(other.seenBy.outcomes, [{ assigned: true, search: 1 }]);
});

test("an assignment whose assigned state was not seen still counts, at its end", () => {
	const { seenBy, observe } = watch();
	observe(assignment(TAXI_ONE), taskState("completed", 3));

	assert.deepEqual(seenBy.outcomes, [{ assigned: true, search: 3 }]);
});

test("a request no taxi took is an outcome once; a cancelled one is none", () => {
	const { seenBy, observe } = watch();
	observe(
		taskState("collecting", 3),
		taskState("noOffers", 3),
		taskState("noOffers", 3),
	);
	assert.deepEqual(seenBy.outcomes, [{ assigned: false }]);

	const other = watch();
	other.observe(taskState("collecting", 1), taskState("cancelled", 1));
	assert.deepEqual(other.seenBy.outcomes, []);
});

test("a ride that did not complete is not reported", () => {
	const { seenBy, observe } = watch();
	observe(assignment(TAXI_ONE), taskState("assigned"), taskState("cancelled"));

	assert.deepEqual(seenBy.completed, []);
});

test("a ride cancelled after the assignment frees its taxi, and a late report does not hold it again", () => {
	const { seenBy, observe } = watch();
	observe(
		assignment(TAXI_ONE),
		progress(TAXI_ONE, "enRoute"),
		taskState("cancelled"),
		// Written before the taxi noticed the end
		progress(TAXI_ONE, "arrived"),
	);

	assert.deepEqual(
		seenBy.statuses.map(([, status]) => status),
		["assigned", "enRoute", "idle"],
	);
	// The taxi is told, once, that the ride it is still on is over
	assert.deepEqual(seenBy.over, [[TASK, TAXI_ONE]]);
});

test("entries that are no record of a task change nothing", () => {
	const { view, seenBy, observe } = watch();
	observe(
		{
			type: "timing",
			observedAt: AT,
			taskId: TASK,
			milestone: "requested",
			sinceRequestMs: 0,
		},
		// A record outside any task: a profile in a public repo
		{ ...seen(TAXI_ONE, OFFER, rideOffer(TASK, 120)), taskId: undefined },
	);

	assert.equal(seenBy.task, undefined);
	assert.deepEqual(seenBy.statuses, []);
	assert.deepEqual(view.allTasks, []);
});

test("the view keeps the newest thousand tasks, however many it has seen", () => {
	const { view } = watch();
	// 1,005 tasks that have ended, each seen through one task state: the five oldest are forgotten
	const ids = Array.from({ length: 1_005 }, (_, index) =>
		taskIdFor(`ride${String(index).padStart(4, "0")}`),
	);
	for (const taskId of ids) {
		view.observe({ ...taskState("noOffers"), taskId });
	}

	assert.deepEqual(
		view.allTasks.map(({ taskId }) => taskId),
		ids.slice(5),
	);
});

test("a ride still under way is kept past the cap, so its end still frees its taxi", () => {
	const { view, seenBy, observe } = watch();
	// The oldest task of all: a ride that lasts while more than a thousand others come and go
	observe(assignment(TAXI_ONE), progress(TAXI_ONE, "enRoute"));
	const ids = Array.from({ length: 1_005 }, (_, index) =>
		taskIdFor(`ride${String(index).padStart(4, "0")}`),
	);
	for (const taskId of ids) {
		view.observe({ ...taskState("noOffers"), taskId });
	}
	// The cap holds, at the cost of the oldest ended tasks; the ride is still there
	assert.equal(view.allTasks.length, 1_000);
	assert.equal(view.allTasks[0].taskId, TASK);
	assert.equal(view.allTasks[0].assignedAgent, TAXI_ONE);

	observe(taskState("cancelled"));
	assert.deepEqual(seenBy.over, [[TASK, TAXI_ONE]]);
	assert.equal(seenBy.statuses.at(-1)?.[1], "idle");
});
