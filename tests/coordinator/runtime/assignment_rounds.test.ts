import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_BILLING_CONFIG } from "../../../core/coordinator/config/billing_config.js";
import {
	DEFAULT_TASKS_CONFIG,
	type TasksConfig,
} from "../../../core/coordinator/config/tasks_config.js";
import { createMemoryStores } from "../../../core/coordinator/data/memory_stores.js";
import {
	type Clock,
	ManualClock,
} from "../../../core/coordinator/library/clock.js";
import { BillingRuntime } from "../../../core/coordinator/runtime/billing.js";
import { TaskRunner } from "../../../core/coordinator/runtime/task_runner.js";
import type { MatchingEngine } from "../../../core/protocol/interfaces/internal/matching_engine.js";
import type { CoordinatorStores } from "../../../core/protocol/interfaces/internal/stores.js";
import { WeightedRanking } from "../../../services/matching_service/weighted_ranking.js";
import {
	COORDINATOR,
	created,
	decline,
	deleted,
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
	matching: MatchingEngine = new WeightedRanking(),
	config: TasksConfig = CONFIG,
): Promise<Harness> {
	const errors: unknown[] = [];
	const runner = new TaskRunner(
		{
			stores,
			spaces,
			router: fakeRouter,
			matching,
			signer: fakeSigner,
			billing: new BillingRuntime(stores, DEFAULT_BILLING_CONFIG),
			clock,
			onError: (error) => errors.push(error),
		},
		config,
	);
	await runner.start();
	return { stores, spaces, clock, runner, errors };
}

async function seededHarness(
	matching: MatchingEngine = new WeightedRanking(),
): Promise<Harness> {
	const stores = createMemoryStores(COORDINATOR);
	await seedParticipants(stores);
	return startHarness(stores, undefined, undefined, matching);
}

// A gate a test opens by hand: hold() waits behind it, reached resolves once something does
function gate() {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	let arrive = () => {};
	const reached = new Promise<void>((resolve) => {
		arrive = resolve;
	});
	return {
		open,
		reached,
		hold: async () => {
			arrive();
			await opened;
		},
	};
}

// Lets the steps that are not held run: turns of the event loop until the condition holds
async function until(condition: () => Promise<boolean>): Promise<void> {
	for (let turn = 0; turn < 100; turn++) {
		if (await condition()) {
			return;
		}
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert.fail("the condition never held");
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

	test("a task the rounds have no free taxi for widens one batch a round, then ends in noOffers", async (context) => {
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
		// No taxi left to add: the next batch asks no one new, and waits for the next round all
		// the same, so a taxi freed meanwhile could still take the task
		assert.equal(spaces.phaseOf(second), "collecting");
		assert.equal(spaces.lastState(second)?.search?.batch, 2);
		await advance(harness, 10_000);
		assert.equal(spaces.phaseOf(second), "collecting");
		assert.equal(spaces.lastState(second)?.search?.batch, 3);
		await advance(harness, 10_000);
		assert.equal(spaces.phaseOf(second), "noOffers");
		assert.deepEqual(spaces.lastState(second)?.search, {
			batch: 3,
			batches: 3,
			candidates: 2,
		});
		assert.deepEqual(harness.errors, []);
	});

	test("a round whose timer fires a moment early still runs once, and the search widens by one batch", async (context) => {
		// Node.js fires a timer up to a millisecond before the time it was set for now and then.
		// The round then saw a clock just short of its own time, set the next round for that same
		// time, and ran twice in a row: every search without a taker widened by two batches
		const manual = new ManualClock(START);
		const firstRoundAt = START.getTime() + 10_000;
		let early = true;
		let behindMs = 0;
		const clock: Clock = {
			now: () => new Date(manual.now().getTime() - behindMs),
			setTimer: (at, callback) =>
				manual.setTimer(at, () => {
					// The first round's timer: the clock still reads 1 ms before it
					behindMs = early && at.getTime() === firstRoundAt ? 1 : 0;
					early = early && behindMs === 0;
					try {
						callback();
					} finally {
						behindMs = 0;
					}
				}),
		};
		const stores = createMemoryStores(COORDINATOR);
		await seedParticipants(stores);
		const spaces = new FakeSpaceService();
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
		context.after(() => runner.stop());

		// Both taxis decline: no one takes the task, so each round widens its search by a batch
		const taskId = taskIdFor("roundearly");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await runner.settled();
		spaces.pushOffer(created(TAXI_ONE, "d1", decline(taskId)));
		spaces.pushOffer(created(TAXI_TWO, "d2", decline(taskId)));
		await runner.settled();

		manual.advanceBy(10_000);
		await runner.settled();
		assert.equal(spaces.lastState(taskId)?.search?.batch, 2);
		manual.advanceBy(10_000);
		await runner.settled();
		assert.equal(spaces.lastState(taskId)?.search?.batch, 3);
		assert.equal(spaces.phaseOf(taskId), "collecting");
		assert.deepEqual(errors, []);
	});

	test("with the network timings stretched, rounds run at the longer interval and answer windows grow with it (ADR-020)", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		const { spaces, runner } = harness;
		// Ten times as long: rounds every 100 s, at its multiples since 1970 (START is one)
		assert.deepEqual(runner.setTimingScale(1_000), {
			percent: 1_000,
			assignmentIntervalMs: 100_000,
		});
		const taskId = taskIdFor("stretched");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await runner.settled();
		// The feed's 30 s answer window, ten times as long
		assert.equal(
			spaces.lastState(taskId)?.respondBy,
			new Date(START.getTime() + 300_000).toISOString(),
		);
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 60)));
		spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 90)));
		await runner.settled();

		// No round at 10 s any more
		await advance(harness, 10_000);
		assert.equal(spaces.phaseOf(taskId), "collecting");
		await advance(harness, 90_000);
		assert.equal(spaces.assignments.get(taskId)?.agent, TAXI_ONE);

		// Back to half the configured: rounds every 5 s from the next multiple of it
		assert.deepEqual(runner.setTimingScale(50), {
			percent: 50,
			assignmentIntervalMs: 5_000,
		});
		assert.throws(() => runner.setTimingScale(5), RangeError);
		assert.deepEqual(harness.errors, []);
	});

	test("stretched timings keep rounds on, however short, and off where they are configured off", async (context) => {
		const stores = createMemoryStores(COORDINATOR);
		await seedParticipants(stores);
		const short = await startHarness(stores, undefined, undefined, undefined, {
			...CONFIG,
			assignmentIntervalMs: 5,
		});
		context.after(() => short.runner.stop());
		// A tenth of 5 ms rounds to 0, which would end the rounds: 1 ms instead
		assert.deepEqual(short.runner.setTimingScale(10), {
			percent: 10,
			assignmentIntervalMs: 1,
		});
		assert.deepEqual(short.runner.setTimingScale(100), {
			percent: 100,
			assignmentIntervalMs: 5,
		});

		const none = await startHarness(
			createMemoryStores(COORDINATOR),
			undefined,
			undefined,
			undefined,
			{ ...CONFIG, assignmentIntervalMs: 0 },
		);
		context.after(() => none.runner.stop());
		assert.deepEqual(none.runner.setTimingScale(1_000), {
			percent: 1_000,
			assignmentIntervalMs: 0,
		});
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

	test("an answer withdrawn after the round found the task ready keeps it collecting", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		const { spaces, stores } = harness;
		const taskId = taskIdFor("roundwithdrawn");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await harness.runner.settled();
		// Taxi one accepts, taxi two declines: everyone has answered
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 60)));
		spaces.pushOffer(created(TAXI_TWO, "d1", decline(taskId)));
		await harness.runner.settled();

		// The round reads the open tasks and finds this one ready; taxi two's decline is deleted
		// before the round's step in the task's queue
		const held = gate();
		const { tasks } = stores;
		const listOpen = tasks.listOpen.bind(tasks);
		let holding = true;
		tasks.listOpen = async () => {
			const open = await listOpen();
			if (holding) {
				holding = false;
				await held.hold();
			}
			return open;
		};
		harness.clock.advanceBy(10_000);
		await held.reached;
		spaces.pushOffer(
			deleted(TAXI_TWO, "com.hivemind-network.agent.offer", "d1"),
		);
		await until(
			async () => (await stores.tasks.get(taskId))?.offers.length === 1,
		);
		held.open();
		await harness.runner.settled();

		// Taxi two has not answered now, and respondBy is still ahead
		assert.equal(spaces.phaseOf(taskId), "collecting");
		assert.equal(spaces.assignments.size, 0);
		assert.deepEqual(harness.errors, []);
	});

	test("choose mode shows the terms an offer has when the options go out", async (context) => {
		// The round's first ranking waits until taxi one has changed its offer
		const held = gate();
		const ranking = new WeightedRanking();
		let holding = true;
		const matching: MatchingEngine = {
			rank: async (criteria, candidates) => {
				if (holding) {
					holding = false;
					await held.hold();
				}
				return ranking.rank(criteria, candidates);
			},
			assignRound: (criteria, tasks) => ranking.assignRound(criteria, tasks),
		};
		const harness = await seededHarness(matching);
		context.after(() => harness.runner.stop());
		const { spaces } = harness;
		const taskId = taskIdFor("roundchanged");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId, "choose")));
		await harness.runner.settled();
		holding = false;
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 60)));
		spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 90)));
		await harness.runner.settled();

		holding = true;
		harness.clock.advanceBy(10_000);
		await held.reached;
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 200)));
		await new Promise((resolve) => setImmediate(resolve));
		held.open();
		await harness.runner.settled();

		// Taxi one's 200 s, not the 60 s the round first ranked
		const options = spaces.lastState(taskId)?.options ?? [];
		assert.deepEqual(
			options.map(({ agent }) => agent),
			[TAXI_TWO, TAXI_ONE],
		);
		const terms = options[1].terms as unknown as { pickupEtaSeconds: number };
		assert.equal(terms.pickupEtaSeconds, 200);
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
