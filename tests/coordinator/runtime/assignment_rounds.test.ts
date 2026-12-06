import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_BILLING_CONFIG } from "../../../core/coordinator/config/billing_config.js";
import {
	DEFAULT_TASKS_CONFIG,
	type TasksConfig,
} from "../../../core/coordinator/config/tasks_config.js";
import { createMemoryStores } from "../../../core/coordinator/data/memory_stores.js";
import { ManualClock } from "../../../core/coordinator/library/clock.js";
import { BillingRuntime } from "../../../core/coordinator/runtime/billing.js";
import { TaskRunner } from "../../../core/coordinator/runtime/task_runner.js";
import type { CoordinatorStores } from "../../../core/protocol/interfaces/internal/stores.js";
import { WeightedRanking } from "../../../services/matching_service/weighted_ranking.js";
import {
	COORDINATOR,
	created,
	FakeSpaceService,
	fakeRouter,
	fakeSigner,
	RIDER,
	rideOffer,
	rideRequest,
	START,
	seedParticipants,
	TAXI_ONE,
	TAXI_TWO,
	taskIdFor,
} from "../fixtures.js";

// Assignment rounds (ADR-012): every assignmentIntervalMs the coordinator assigns all tasks whose
// collection has ended at once, with the real matching service. Fake spaces and a manual clock;
// START is a multiple of the interval, so the first round runs at START + 10 s.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Harness
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const CONFIG: TasksConfig = {
	...DEFAULT_TASKS_CONFIG,
	assignmentIntervalMs: 10_000,
};

interface Harness {
	stores: CoordinatorStores;
	spaces: FakeSpaceService;
	clock: ManualClock;
	runner: TaskRunner;
	errors: unknown[];
}

async function startHarness(
	stores: CoordinatorStores,
	spaces = new FakeSpaceService(),
	clock = new ManualClock(START),
): Promise<Harness> {
	const errors: unknown[] = [];
	const runner = new TaskRunner(
		{
			stores,
			spaces,
			router: fakeRouter,
			matching: new WeightedRanking(),
			signer: fakeSigner,
			billing: new BillingRuntime(stores, DEFAULT_BILLING_CONFIG),
			clock,
			onError: (error) => errors.push(error),
		},
		CONFIG,
	);
	await runner.start();
	return { stores, spaces, clock, runner, errors };
}

async function seededHarness(): Promise<Harness> {
	const stores = createMemoryStores(COORDINATOR);
	await seedParticipants(stores);
	return startHarness(stores);
}

// Moves the clock and lets the steps the timers queued run
async function advance(harness: Harness, durationMs: number): Promise<void> {
	harness.clock.advanceBy(durationMs);
	await harness.runner.settled();
}

// Two requests of the rider, each answered by both taxis with the given pickup times (seconds)
async function twoTasks(
	harness: Harness,
	pickupSeconds: {
		first: [number, number];
		second: [number, number];
	},
	modes: ["auto" | "choose", "auto" | "choose"] = ["auto", "auto"],
) {
	const { spaces } = harness;
	const first = taskIdFor("roundfirst");
	const second = taskIdFor("roundsecond");
	spaces.pushRequest(created(RIDER, "r1", rideRequest(first, modes[0])));
	spaces.pushRequest(created(RIDER, "r2", rideRequest(second, modes[1])));
	await harness.runner.settled();
	spaces.pushOffer(
		created(TAXI_ONE, "o1", rideOffer(first, pickupSeconds.first[0])),
	);
	spaces.pushOffer(
		created(TAXI_TWO, "o2", rideOffer(first, pickupSeconds.first[1])),
	);
	spaces.pushOffer(
		created(TAXI_ONE, "o3", rideOffer(second, pickupSeconds.second[0])),
	);
	spaces.pushOffer(
		created(TAXI_TWO, "o4", rideOffer(second, pickupSeconds.second[1])),
	);
	await harness.runner.settled();
	return { first, second };
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("assignment rounds", () => {
	test("a task whose collection ended waits in collecting until the round", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		const { first } = await twoTasks(harness, {
			first: [60, 70],
			second: [65, 600],
		});

		// Both taxis answered, so collection has ended; the round is still 10 s away
		await advance(harness, 9_000);
		assert.equal(harness.spaces.phaseOf(first), "collecting");

		await advance(harness, 1_000);
		assert.equal(harness.spaces.phaseOf(first), "assigned");
		assert.deepEqual(harness.errors, []);
	});

	test("the round spreads the taxis over its tasks, not the best to whichever task comes first", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		// Taxi one is best for both. Given to the first task, the second would wait 10 minutes for
		// taxi two; the round gives the first task taxi two (70 s) and the second taxi one (65 s)
		const { first, second } = await twoTasks(harness, {
			first: [60, 70],
			second: [65, 600],
		});

		await advance(harness, 10_000);
		assert.equal(harness.spaces.assignments.get(first)?.agent, TAXI_TWO);
		assert.equal(harness.spaces.assignments.get(second)?.agent, TAXI_ONE);
		assert.deepEqual(harness.errors, []);
	});

	test("a task the round has no free taxi for ends in noOffers", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		const { spaces } = harness;
		const first = taskIdFor("roundonlyone");
		const second = taskIdFor("roundonlytwo");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(first)));
		spaces.pushRequest(created(RIDER, "r2", rideRequest(second)));
		await harness.runner.settled();
		// Only taxi one accepts, for both; taxi two declines both
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(first, 60)));
		spaces.pushOffer(created(TAXI_ONE, "o2", rideOffer(second, 120)));
		spaces.pushOffer(
			created(TAXI_TWO, "o3", { ...rideOffer(first, 0), decision: "decline" }),
		);
		spaces.pushOffer(
			created(TAXI_TWO, "o4", { ...rideOffer(second, 0), decision: "decline" }),
		);
		await harness.runner.settled();

		await advance(harness, 10_000);
		assert.equal(spaces.assignments.get(first)?.agent, TAXI_ONE);
		assert.equal(spaces.phaseOf(second), "noOffers");
		assert.deepEqual(harness.errors, []);
	});

	test("choose mode gets its options after auto mode, without the taxis auto mode took", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		const { first, second } = await twoTasks(
			harness,
			{ first: [60, 70], second: [65, 75] },
			["auto", "choose"],
		);

		await advance(harness, 10_000);
		const { spaces } = harness;
		assert.equal(spaces.assignments.get(first)?.agent, TAXI_ONE);
		assert.equal(spaces.phaseOf(second), "awaitingSelection");
		assert.deepEqual(
			spaces.lastState(second)?.options?.map(({ agent }) => agent),
			[TAXI_TWO],
		);
		assert.deepEqual(harness.errors, []);
	});

	test("after a restart, a task whose collection ended is assigned at the next round", async () => {
		const first = await seededHarness();
		const { stores, spaces, clock } = first;
		const { first: taskId } = await twoTasks(first, {
			first: [60, 70],
			second: [65, 600],
		});
		await first.runner.stop();

		// Down past the round it should have had; the next process assigns it at its first round
		clock.advanceBy(25_000);
		const second = await startHarness(stores, spaces, clock);
		assert.equal(spaces.phaseOf(taskId), "collecting");
		await advance(second, 5_000);
		assert.equal(spaces.phaseOf(taskId), "assigned");
		await second.runner.stop();
		assert.deepEqual([...first.errors, ...second.errors], []);
	});

	test("a stopped runner runs no more rounds", async () => {
		const harness = await seededHarness();
		const { first } = await twoTasks(harness, {
			first: [60, 70],
			second: [65, 600],
		});
		await harness.runner.stop();

		await advance(harness, 30_000);
		assert.equal(harness.spaces.phaseOf(first), "collecting");
		assert.equal(harness.clock.pendingTimers, 0);
	});
});
