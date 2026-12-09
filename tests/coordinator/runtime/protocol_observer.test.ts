import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { TID } from "@atproto/common-web";
import { l } from "@atproto/lex";
import {
	DEFAULT_OBSERVER_CONFIG,
	type ObserverConfig,
} from "../../../core/coordinator/config/observer_config.js";
import { ManualClock } from "../../../core/coordinator/library/clock.js";
import { ProtocolObserver } from "../../../core/coordinator/runtime/protocol_observer.js";
import {
	LocalSimGateway,
	LocalSimSpaceAuthority,
} from "../../../core/protocol/communication/in_memory/at_gateway_localsim.js";
import { AtProtocolNetwork } from "../../../core/protocol/communication/in_memory/at_protocol_network.js";
import * as hivemind from "../../../core/protocol/generated/com/hivemind-network.js";
import type {
	ProtocolAnomaly,
	ProtocolLogEntry,
	TaskTiming,
} from "../../../core/protocol/interfaces/internal/protocol_log.js";
import type {
	Assignment,
	Did,
	Dispatch,
	TaskId,
	TypedObject,
} from "../../../core/protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../../../core/protocol/protocol_config/coordinator_service.js";
import {
	offerIntakeSpaceRef,
	requestIntakeSpaceRef,
	taskSpaceRef,
} from "../../../core/protocol/protocol_config/space_definition.js";
import { AtprotoSpaces } from "../../../services/space_service/atproto_spaces.js";
import { loadSpacePolicies } from "../../services/space_service/space_policies.js";
import {
	COORDINATOR,
	DOWNTOWN_FEED,
	FEED_OWNER,
	feedDeclaration,
	RIDER,
	rideOffer,
	rideRequest,
	START,
	TAXI_ONE,
	TAXI_TWO,
	taskIdFor,
} from "../fixtures.js";

// The protocol observer on the in-memory network. The coordinator's side is written through
// AtprotoSpaces by hand, so each test controls exactly which records appear and when; the space
// access check admits everyone. The observer's clock is a ManualClock: its retries and grace
// periods only run when a test moves it.

const GRACE_MS = 1_000;
const CONFIG = {
	...DEFAULT_OBSERVER_CONFIG,
	includeRecords: false,
	crossSpaceGraceMs: GRACE_MS,
	afterEndFollowMs: GRACE_MS,
};

async function observedWorld(config: ObserverConfig = CONFIG) {
	const network = new AtProtocolNetwork();
	network.registerService(coordinatorServiceId(COORDINATOR), {
		checkUserAccess: async () => true,
	});
	const coordinator = new LocalSimGateway(network, COORDINATOR);
	const spaces = new AtprotoSpaces(
		{
			coordinator: COORDINATOR,
			gateway: coordinator,
			authority: new LocalSimSpaceAuthority(network, COORDINATOR),
		},
		await loadSpacePolicies(COORDINATOR),
	);
	await spaces.setUpIntakes();
	const clock = new ManualClock(START);
	const entries: ProtocolLogEntry[] = [];
	const observer = new ProtocolObserver(
		{
			gateway: new LocalSimGateway(network, COORDINATOR),
			coordinator: COORDINATOR,
			clock,
			onEntry: (entry) => entries.push(entry),
		},
		config,
	);
	await observer.start();
	const gatewayOf = (did: Did) => new LocalSimGateway(network, did);

	// Let deliveries arrive, then move the clock so retries and grace periods run
	const settle = async (advanceMs = 0) => {
		await setImmediate();
		if (advanceMs > 0) {
			clock.advanceBy(advanceMs);
			await setImmediate();
		}
	};
	const anomalies = () =>
		entries.filter(
			(entry): entry is ProtocolAnomaly => entry.type === "anomaly",
		);
	const timings = () =>
		entries.filter((entry): entry is TaskTiming => entry.type === "timing");
	return {
		network,
		spaces,
		coordinator,
		observer,
		clock,
		entries,
		gatewayOf,
		settle,
		anomalies,
		timings,
	};
}

type World = Awaited<ReturnType<typeof observedWorld>>;

// A task as the coordinator opens it: request by the rider, task space, dispatch, collecting
async function openTask(world: World, taskId: TaskId, respondByMs = 30_000) {
	await world
		.gatewayOf(RIDER)
		.putSpaceRecord(
			requestIntakeSpaceRef(COORDINATOR),
			hivemind.requester.request.$nsid,
			TID.nextStr(),
			l.asUnknown$TypedObject(rideRequest(taskId)),
		);
	await world.spaces.createTaskSpace(taskId, RIDER);
	await world.spaces.writeDispatch(
		DOWNTOWN_FEED,
		dispatchFor(taskId, respondByMs),
	);
	await world.spaces.writeTaskState(taskId, state("collecting"));
	// The observer tried the task space before it existed; its retry finds it
	await world.settle(CONFIG.spaceRetryMs);
}

function dispatchFor(taskId: TaskId, respondByMs: number): Dispatch {
	return {
		$type: hivemind.coordinator.dispatch.$nsid,
		taskId,
		payload: rideRequest(taskId).payload,
		respondBy: l.toDatetimeString(new Date(START.getTime() + respondByMs)),
		createdAt: l.toDatetimeString(START),
	};
}

function state(phase: string, assignedAgent?: Did) {
	return {
		$type: hivemind.coordinator.taskState.$nsid,
		phase,
		...(assignedAgent === undefined ? {} : { assignedAgent }),
		updatedAt: l.toDatetimeString(START),
	} as Parameters<AtprotoSpaces["writeTaskState"]>[1];
}

function assignment(taskId: TaskId, agent: Did): Assignment {
	const terms = rideOffer(taskId, 120).payload;
	assert.ok(terms);
	return {
		$type: hivemind.coordinator.assignment.$nsid,
		taskId,
		agent,
		requester: RIDER,
		request: rideRequest(taskId).payload,
		terms,
		issuedAt: l.toDatetimeString(START),
		attestation: {
			keyId: `${COORDINATOR}#hivemind_attestation`,
			signature: new Uint8Array([1]),
		},
	};
}

async function answer(
	world: World,
	agent: Did,
	taskId: TaskId,
	createdAt = START,
) {
	await world.gatewayOf(agent).putSpaceRecord(
		offerIntakeSpaceRef(COORDINATOR),
		hivemind.agent.offer.$nsid,
		TID.nextStr(),
		l.asUnknown$TypedObject({
			...rideOffer(taskId, 120),
			createdAt: l.toDatetimeString(createdAt),
		}),
	);
}

async function report(
	world: World,
	agent: Did,
	taskId: TaskId,
	status: string,
) {
	await world.gatewayOf(agent).putSpaceRecord(
		taskSpaceRef(COORDINATOR, taskId),
		hivemind.agent.progress.$nsid,
		TID.nextStr(),
		l.asUnknown$TypedObject({
			$type: hivemind.agent.progress.$nsid,
			status,
			createdAt: l.toDatetimeString(START),
		}),
	);
}

test("logs every record of a ride and when each step was reached", async (t) => {
	const world = await observedWorld();
	t.after(() => world.observer.stop());
	const taskId = taskIdFor("observedride");

	// The feed is declared on the firehose; the observer follows its space once it exists
	await world
		.gatewayOf(FEED_OWNER)
		.putRecord(
			hivemind.feed.declaration.$nsid,
			"downtown",
			feedDeclaration() as unknown as TypedObject,
		);
	await world.spaces.setUpFeedSpace(DOWNTOWN_FEED);
	await world.settle(CONFIG.spaceRetryMs);

	await openTask(world, taskId);
	await answer(world, TAXI_ONE, taskId);
	await world.settle(5);
	await world.spaces.closeDispatch(DOWNTOWN_FEED, taskId);
	await world.spaces.assign(taskId, assignment(taskId, TAXI_ONE));
	await world.spaces.writeTaskState(taskId, state("assigned", TAXI_ONE));
	await world.settle(5);
	await report(world, TAXI_ONE, taskId, "completed");
	await world.spaces.writeTaskState(taskId, state("completed", TAXI_ONE));
	await world.settle(GRACE_MS);

	assert.deepEqual(world.anomalies(), []);
	assert.deepEqual(
		world.timings().map(({ milestone, phase }) => [milestone, phase]),
		[
			["requested", undefined],
			["dispatched", undefined],
			["firstAnswer", undefined],
			// assign() writes the assignment before the assigned phase; it ends collection
			["collected", "assigned"],
			["assigned", undefined],
			["ended", "completed"],
		],
	);
	const places = new Set(
		world.entries.flatMap((entry) =>
			entry.type === "record" ? [entry.place] : [],
		),
	);
	assert.deepEqual([...places].sort(), [
		"feed",
		"offerIntake",
		"public",
		"requestIntake",
		"task",
	]);
	// Records stay out of the log unless the config asks for them (personal data)
	assert.ok(
		world.entries.every(
			(entry) => entry.type !== "record" || entry.record === undefined,
		),
	);
});

// The demo's runner with a crowd of riders: every answer would be read once more than the
// coordinator reads it, so it leaves the offer intake alone and logs the rest of the ride
test("with tasksSince, a request written earlier is logged but its task is not followed", async (t) => {
	const requestedAt = Date.parse(rideRequest(taskIdFor("when")).createdAt);
	// One world that counts the request as earlier, one that counts it as its own
	const later = await observedWorld({ ...CONFIG, tasksSince: requestedAt + 1 });
	const own = await observedWorld({ ...CONFIG, tasksSince: requestedAt });
	t.after(() => later.observer.stop());
	t.after(() => own.observer.stop());

	await openTask(later, taskIdFor("earlier"));
	await openTask(own, taskIdFor("own"));

	const places = (world: World) =>
		world.entries.flatMap((entry) =>
			entry.type === "record" ? [entry.place] : [],
		);
	// The earlier request is still seen in the intake; nothing of its task space is read
	assert.ok(places(later).includes("requestIntake"));
	assert.ok(!places(later).includes("task"));
	assert.deepEqual(later.timings(), []);
	assert.deepEqual(later.anomalies(), []);
	// The other is followed as before
	assert.ok(places(own).includes("task"));
	assert.ok(own.timings().some((timing) => timing.milestone === "requested"));
});

test("without the offer intake, logs no answers and still follows the ride", async (t) => {
	const world = await observedWorld({ ...CONFIG, followOfferIntake: false });
	t.after(() => world.observer.stop());
	const taskId = taskIdFor("nointake");

	await openTask(world, taskId);
	await answer(world, TAXI_ONE, taskId);
	await world.settle(5);
	await world.spaces.assign(taskId, assignment(taskId, TAXI_ONE));
	await world.spaces.writeTaskState(taskId, state("assigned", TAXI_ONE));
	await report(world, TAXI_ONE, taskId, "completed");
	await world.spaces.writeTaskState(taskId, state("completed", TAXI_ONE));
	await world.settle(GRACE_MS);

	assert.deepEqual(world.anomalies(), []);
	assert.deepEqual(
		world.timings().map(({ milestone }) => milestone),
		["requested", "collected", "assigned", "ended"],
	);
	assert.ok(
		world.entries.every(
			(entry) => entry.type !== "record" || entry.place !== "offerIntake",
		),
	);
});

test("flags a record written by the wrong role, and a phase after the end phase", async (t) => {
	const world = await observedWorld();
	t.after(() => world.observer.stop());
	const taskId = taskIdFor("wrongwriter");
	await openTask(world, taskId);
	await world.spaces.assign(taskId, assignment(taskId, TAXI_ONE));

	// The agent, now a member, writes the coordinator's task state; another agent's progress
	await world
		.gatewayOf(TAXI_ONE)
		.putSpaceRecord(
			taskSpaceRef(COORDINATOR, taskId),
			hivemind.coordinator.taskState.$nsid,
			"self",
			l.asUnknown$TypedObject(state("completed")),
		);
	await world.spaces.writeTaskState(taskId, state("completed", TAXI_ONE));
	await world.spaces.writeTaskState(taskId, state("assigned", TAXI_ONE));
	await world.settle();

	assert.deepEqual(
		world.anomalies().map(({ rule, author }) => [rule, author]),
		[
			["wrongWriter", TAXI_ONE],
			["afterEnd", undefined],
		],
	);
});

test("flags an agent assigned to two active tasks once the grace period passed", async (t) => {
	const world = await observedWorld();
	t.after(() => world.observer.stop());
	const [first, second, third] = ["busyfirst", "busysecond", "busythird"].map(
		taskIdFor,
	);
	for (const taskId of [first, second, third]) {
		await openTask(world, taskId);
	}

	// The first task's end arrives within the grace period: no anomaly
	await world.spaces.assign(first, assignment(first, TAXI_ONE));
	await world.spaces.assign(second, assignment(second, TAXI_ONE));
	await world.settle();
	await world.spaces.writeTaskState(first, state("completed", TAXI_ONE));
	await world.settle(GRACE_MS);
	assert.deepEqual(world.anomalies(), []);

	// The second task never ends before the third assignment: anomaly after the grace period
	await world.spaces.assign(third, assignment(third, TAXI_ONE));
	await world.settle();
	assert.deepEqual(world.anomalies(), []);
	await world.settle(GRACE_MS);
	assert.deepEqual(
		world.anomalies().map(({ rule, author, taskId }) => [rule, author, taskId]),
		[["agentBusy", TAXI_ONE, third]],
	);
});

// ADR-018: assigned, the coordinator closes the dispatch by naming the winner and deletes it once
// the task ended
test("a dispatch closed by naming the winner counts as closed, and must name the agent of the assignment", async (t) => {
	const world = await observedWorld();
	t.after(() => world.observer.stop());
	await world.spaces.setUpFeedSpace(DOWNTOWN_FEED);
	await world
		.gatewayOf(FEED_OWNER)
		.putRecord(
			hivemind.feed.declaration.$nsid,
			"downtown",
			feedDeclaration() as unknown as TypedObject,
		);
	await world.settle();
	// The task goes to `agent`; its dispatch names `named`
	const award = async (taskId: TaskId, agent: Did, named: Did) => {
		await openTask(world, taskId);
		await answer(world, agent, taskId);
		await world.settle(5);
		await world.spaces.assign(taskId, assignment(taskId, agent));
		await world.spaces.writeDispatch(DOWNTOWN_FEED, {
			...dispatchFor(taskId, 30_000),
			assignedAgent: named,
		});
		await world.spaces.writeTaskState(taskId, state("assigned", agent));
	};
	await award(taskIdFor("named"), TAXI_ONE, TAXI_ONE);
	await world.settle(GRACE_MS);
	assert.deepEqual(world.anomalies(), []);

	await award(taskIdFor("misnamed"), TAXI_TWO, TAXI_ONE);
	await world.settle(GRACE_MS);
	assert.deepEqual(
		world.anomalies().map(({ rule }) => rule),
		["wrongWinner"],
	);
});

test("flags a dispatch left open, a late offer and an invalid record", async (t) => {
	const world = await observedWorld();
	t.after(() => world.observer.stop());
	await world.spaces.setUpFeedSpace(DOWNTOWN_FEED);
	await world
		.gatewayOf(FEED_OWNER)
		.putRecord(
			hivemind.feed.declaration.$nsid,
			"downtown",
			feedDeclaration() as unknown as TypedObject,
		);
	await world.settle();
	const taskId = taskIdFor("leftopen");
	await openTask(world, taskId, 1_000);

	// An answer its author dates after respondBy
	await answer(world, TAXI_TWO, taskId, new Date(START.getTime() + 2_000));
	// The task leaves collecting, but its dispatch is never deleted
	await world.spaces.writeTaskState(taskId, state("noOffers"));
	// A task state without its required updatedAt
	await world.coordinator.putSpaceRecord(
		taskSpaceRef(COORDINATOR, taskId),
		hivemind.coordinator.taskState.$nsid,
		"self",
		l.asUnknown$TypedObject({
			$type: hivemind.coordinator.taskState.$nsid,
			phase: "noOffers",
		}),
	);
	await world.settle(GRACE_MS);

	// The late answer is judged after the grace period, as a dispatch asking its author for a
	// precise offer could still be on its way
	assert.deepEqual(
		world.anomalies().map(({ rule }) => rule),
		["invalidRecord", "lateOffer", "dispatchLeftOpen"],
	);
});

test("leaves agent statuses out of the log, and does not count a dispatch open during selection as left open", async (t) => {
	const world = await observedWorld();
	t.after(() => world.observer.stop());
	await world.spaces.setUpFeedSpace(DOWNTOWN_FEED);
	await world
		.gatewayOf(FEED_OWNER)
		.putRecord(
			hivemind.feed.declaration.$nsid,
			"downtown",
			feedDeclaration() as unknown as TypedObject,
		);
	await world.settle();
	const taskId = taskIdFor("statusnotlogged");
	await openTask(world, taskId);
	const logged = world.entries.length;

	// A taxi reports its status (ADR-017)
	await world.gatewayOf(TAXI_ONE).putSpaceRecord(
		offerIntakeSpaceRef(COORDINATOR),
		hivemind.agent.status.$nsid,
		"self",
		l.asUnknown$TypedObject({
			$type: hivemind.agent.status.$nsid,
			operationalStatus: "available",
			updatedAt: l.toDatetimeString(START),
		}),
	);
	// The requester chooses: the dispatch stays open meanwhile (ADR-016)
	await world.spaces.writeTaskState(taskId, state("awaitingSelection"));
	await world.settle(GRACE_MS);
	assert.ok(
		world.entries
			.slice(logged)
			.every(
				(entry) =>
					entry.type !== "record" ||
					entry.collection !== hivemind.agent.status.$nsid,
			),
	);
	assert.deepEqual(world.anomalies(), []);
});

test("a precise offer seen before the dispatch that asked for it is not late", async (t) => {
	const world = await observedWorld();
	t.after(() => world.observer.stop());
	await world.spaces.setUpFeedSpace(DOWNTOWN_FEED);
	await world
		.gatewayOf(FEED_OWNER)
		.putRecord(
			hivemind.feed.declaration.$nsid,
			"downtown",
			feedDeclaration() as unknown as TypedObject,
		);
	await world.settle();
	const taskId = taskIdFor("refinedfirst");
	await openTask(world, taskId, 1_000);

	// The offer intake syncs first: taxi one's precise offer, dated after respondBy, then the
	// dispatch that asked it until 4 s
	await answer(world, TAXI_ONE, taskId, new Date(START.getTime() + 2_000));
	await world.settle();
	await world.spaces.writeDispatch(DOWNTOWN_FEED, {
		...dispatchFor(taskId, 1_000),
		refine: {
			agents: [TAXI_ONE],
			respondBy: l.toDatetimeString(new Date(START.getTime() + 4_000)),
		},
	});
	await world.settle(GRACE_MS);

	assert.deepEqual(world.anomalies(), []);
});

test("a precise offer asked for after respondBy is not late until the refinement's respondBy", async (t) => {
	const world = await observedWorld();
	t.after(() => world.observer.stop());
	await world.spaces.setUpFeedSpace(DOWNTOWN_FEED);
	await world
		.gatewayOf(FEED_OWNER)
		.putRecord(
			hivemind.feed.declaration.$nsid,
			"downtown",
			feedDeclaration() as unknown as TypedObject,
		);
	await world.settle();
	const taskId = taskIdFor("refinedlate");
	await openTask(world, taskId, 1_000);

	// Two-step offers (ADR-013): taxi one is asked for a precise offer until 4 s, taxi two is not
	await world.spaces.writeDispatch(DOWNTOWN_FEED, {
		...dispatchFor(taskId, 1_000),
		refine: {
			agents: [TAXI_ONE],
			respondBy: l.toDatetimeString(new Date(START.getTime() + 4_000)),
		},
	});
	await world.settle();
	await answer(world, TAXI_ONE, taskId, new Date(START.getTime() + 2_000));
	await answer(world, TAXI_TWO, taskId, new Date(START.getTime() + 2_000));
	await world.settle(GRACE_MS);

	assert.deepEqual(
		world.anomalies().map(({ rule, author }) => [rule, author]),
		[["lateOffer", TAXI_TWO]],
	);
});
