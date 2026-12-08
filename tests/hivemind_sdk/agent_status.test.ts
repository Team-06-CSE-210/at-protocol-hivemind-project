import assert from "node:assert/strict";
import { test } from "node:test";
import { l } from "@atproto/lex";
import * as hivemind from "../../core/protocol/generated/com/hivemind-network.js";
import type { RecordChange } from "../../core/protocol/interfaces/internal/atproto_gateway.js";
import type {
	AgentStatus,
	Dispatch,
	TypedObject,
} from "../../core/protocol/interfaces/internal/types.js";
import { offerIntakeSpaceRef } from "../../core/protocol/protocol_config/space_definition.js";
import { AgentStatusReporter } from "../../hivemind_sdk/agent_status.js";
import {
	AgentOfferRouter,
	HivemindAgent,
} from "../../hivemind_sdk/hivemind_agent.js";
import {
	COORDINATOR,
	DOWNTOWN_FEED,
	LITTLE_ITALY,
	OPERATOR,
	rideOffer,
	TAXI_ONE,
	TAXI_TWO,
} from "../coordinator/fixtures.js";
import { eventually } from "../gateway/gateway_contract.js";
import { createOfferRoutingWorld } from "./offer_routing_world.js";

// Pre-filtered dispatch on the agent's side (ADR-017): an agent answers only the dispatches that
// name it, and reports its status for the coordinator's pre-filter.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const CAPACITY = l.asUnknown$TypedObject(
	hivemind.mobility.ride.capacity.build({ seats: 4 }),
) as TypedObject;

// A router for taxi one that counts its decisions; knowsSelf false: it is not told its DID
async function routerWorld(knowsSelf = true) {
	const world = await createOfferRoutingWorld();
	let decisions = 0;
	const errors: unknown[] = [];
	const router = new AgentOfferRouter({
		gateway: world.taxi,
		coordinator: COORDINATOR,
		feeds: [DOWNTOWN_FEED],
		...(knowsSelf ? { self: TAXI_ONE } : {}),
		behavior: {
			onDispatch: async (dispatch) => {
				decisions++;
				const { payload } = rideOffer(dispatch.taskId, 180);
				assert.ok(payload);
				return { decision: "accept", payload };
			},
		},
		now: () => world.clock.now(),
		onError: (error) => errors.push(error),
		sleep: async () => {},
	});
	return { ...world, router, errors, decisions: () => decisions };
}

// The statuses written into the offer intake, as the coordinator reads them
async function followStatuses(
	world: Awaited<ReturnType<typeof createOfferRoutingWorld>>,
) {
	const statuses: AgentStatus[] = [];
	const stop = await world.spaces.watchOfferIntake((change: RecordChange) => {
		if (change.collection === hivemind.agent.status.$nsid) {
			statuses.push(hivemind.agent.status.main.parse(change.record));
		}
	});
	return { statuses, stop };
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Answering only when named
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

test("answers a pre-filtered dispatch only once it names the agent, also when a later batch does", async (t) => {
	const world = await routerWorld();
	t.after(() => world.router.stop());
	await world.router.start();
	const firstBatch: Dispatch = { ...world.dispatch, candidates: [TAXI_TWO] };
	await world.publish(firstBatch);
	await world.router.settled();
	assert.equal(world.decisions(), 0);

	await world.publish({ ...firstBatch, candidates: [TAXI_TWO, TAXI_ONE] });
	await eventually(() => assert.equal(world.decisions(), 1));
	await world.router.settled();
	assert.deepEqual(world.errors, []);
});

test("an agent that does not know its own DID answers no pre-filtered dispatch", async (t) => {
	const world = await routerWorld(false);
	t.after(() => world.router.stop());
	await world.router.start();
	await world.publish({ ...world.dispatch, candidates: [TAXI_ONE] });
	await world.router.settled();
	assert.equal(world.decisions(), 0);

	// A dispatch that names no candidates is open to every agent of the feed
	await world.publish(world.dispatch);
	await eventually(() => assert.equal(world.decisions(), 1));
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Status reports
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A reporter whose waits the test ends one by one; look() runs one more look and resolves once
// the reporter waits again
function reporterWorld(failFirstWrites = 0) {
	const written: AgentStatus[] = [];
	const errors: unknown[] = [];
	const waits: number[] = [];
	const world = {
		nowMs: Date.parse("2026-12-07T12:00:00Z"),
		position: { latE7: 327254321, lonE7: -1171683210 },
	};
	let failures = failFirstWrites;
	let endWait = () => {};
	let waiting = () => {};
	const reporter = new AgentStatusReporter({
		gateway: {
			putSpaceRecord: async (space, collection, rkey, record) => {
				assert.equal(space, offerIntakeSpaceRef(COORDINATOR));
				assert.equal(collection, hivemind.agent.status.$nsid);
				assert.equal(rkey, "self");
				if (failures > 0) {
					failures--;
					throw new Error("PDS unavailable");
				}
				written.push(hivemind.agent.status.main.parse(record));
			},
		},
		coordinator: COORDINATOR,
		status: () => ({
			operationalStatus: "available",
			position: world.position,
			capacity: CAPACITY,
		}),
		intervalMs: () => 30_000,
		heartbeatMs: 300_000,
		minMoveMeters: 1_000,
		onError: (error) => errors.push(error),
		now: () => new Date(world.nowMs),
		sleep: (delayMs, signal) => {
			waits.push(delayMs);
			const wait = new Promise((resolve) => {
				endWait = () => resolve(undefined);
				signal.addEventListener("abort", () => resolve(undefined));
			});
			waiting();
			return wait;
		},
	});
	const nextWait = () =>
		new Promise<void>((resolve) => {
			waiting = resolve;
		});
	return {
		world,
		reporter,
		written,
		errors,
		waits,
		start: async () => {
			const started = nextWait();
			reporter.start();
			await started;
		},
		// After the interval, or at once after a change the reporter is told of
		look: async (after = 30_000, wake = () => endWait()) => {
			world.nowMs += after;
			const next = nextWait();
			wake();
			await next;
		},
	};
}

test("the reporter writes a coarse status at once, then only what the pre-filter would notice, and busy while an assignment runs", async () => {
	const { world, reporter, written, errors, waits, start, look } =
		reporterWorld();

	await start();
	assert.equal(written.length, 1);
	assert.deepEqual(written[0].position, {
		latE7: 327250000,
		lonE7: -1171700000,
		uncertaintyMeters: 400,
	});
	assert.equal(written[0].operationalStatus, "available");
	assert.deepEqual(written[0].capacity, CAPACITY);

	// The interval passes and nothing changed: nothing written
	await look();
	assert.equal(written.length, 1);

	// Moved about 300 m (one grid cell, 556 m as reported): still nothing
	world.position = { latE7: 327281321, lonE7: -1171683210 };
	await look();
	assert.equal(written.length, 1);

	// Moved about 1.3 km from what was last written: written
	world.position = { latE7: 327374321, lonE7: -1171683210 };
	await look();
	assert.equal(written.length, 2);
	assert.equal(written[1].position?.latE7, 327350000);

	// An assignment starts: written at once, as busy
	await look(0, () => reporter.assignmentStarted());
	assert.equal(written.length, 3);
	assert.equal(written[2].operationalStatus, "busy");

	// Unchanged for five minutes: written again all the same
	await look(270_000);
	assert.equal(written.length, 3);
	await look();
	assert.equal(written.length, 4);
	assert.equal(written[3].operationalStatus, "busy");

	// The assignment ends: available again at once
	await look(0, () => reporter.assignmentEnded());
	assert.equal(written.length, 5);
	assert.equal(written[4].operationalStatus, "available");

	await reporter.stop();
	assert.ok(waits.every((delayMs) => delayMs === 30_000));
	assert.deepEqual(errors, []);
});

test("a status that failed to be written is tried again at the next look, changed or not", async () => {
	const { reporter, written, errors, start, look } = reporterWorld(1);

	await start();
	assert.equal(written.length, 0);
	assert.equal(errors.length, 1);

	await look();
	assert.equal(written.length, 1);
	await look();
	assert.equal(written.length, 1);
	await reporter.stop();
});

test("HivemindAgent reports its behavior's status into the offer intake once it follows its feeds", async (t) => {
	const world = await createOfferRoutingWorld();
	const intake = await followStatuses(world);
	t.after(intake.stop);
	const errors: unknown[] = [];
	const agent = new HivemindAgent({
		gateway: world.taxi,
		coordinator: COORDINATOR,
		profile: {
			displayName: "Taxi one",
			operator: OPERATOR,
			taskTypes: ["com.hivemind-network.mobility.ride"],
			feeds: [DOWNTOWN_FEED],
		},
		trustedCoordinators: [COORDINATOR],
		behavior: {
			onDispatch: async () => ({ decision: "decline", declineReason: "busy" }),
			onAssignment: async () => {},
			status: () => ({
				operationalStatus: "available",
				position: LITTLE_ITALY,
				capacity: CAPACITY,
			}),
		},
		statusIntervalMs: 3_600_000,
		onError: (error) => errors.push(error),
		now: () => world.clock.now(),
	});
	t.after(() => agent.stop());
	await agent.start();
	await eventually(() => assert.equal(intake.statuses.length, 1));
	assert.equal(intake.statuses[0].operationalStatus, "available");
	assert.equal(intake.statuses[0].position?.uncertaintyMeters, 400);
	assert.deepEqual(errors, []);
});
