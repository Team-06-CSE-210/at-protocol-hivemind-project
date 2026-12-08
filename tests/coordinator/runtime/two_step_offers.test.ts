import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_BILLING_CONFIG } from "../../../core/coordinator/config/billing_config.js";
import type { TasksConfig } from "../../../core/coordinator/config/tasks_config.js";
import { createMemoryStores } from "../../../core/coordinator/data/memory_stores.js";
import { ManualClock } from "../../../core/coordinator/library/clock.js";
import { BillingRuntime } from "../../../core/coordinator/runtime/billing.js";
import { LoadMonitor } from "../../../core/coordinator/runtime/load_monitor.js";
import { TaskRunner } from "../../../core/coordinator/runtime/task_runner.js";
import type { CoordinatorStores } from "../../../core/protocol/interfaces/internal/stores.js";
import type { RefinementProfile } from "../../../core/protocol/interfaces/internal/task_type_module.js";
import type {
	AgentOffer,
	Nsid,
	TaskId,
} from "../../../core/protocol/interfaces/internal/types.js";
import type { AnyTaskTypeModule } from "../../../core/protocol/type_definition/task_types/task_index.js";
import { rideTaskType } from "../../../core/protocol/type_definition/task_types/taxi_ride.js";
import { WeightedRanking } from "../../../services/matching_service/weighted_ranking.js";
import {
	COORDINATOR,
	created,
	DOWNTOWN_FEED,
	FakeSpaceService,
	fakeRouter,
	fakeSigner,
	NO_ROUNDS_TASKS_CONFIG,
	RIDE_TASK_TYPE,
	RIDER,
	rideOffer,
	rideRequest,
	START,
	seedParticipants,
	TAXI_ONE,
	TAXI_TWO,
	taskIdFor,
} from "../fixtures.js";

// Two-step offers (ADR-013): agents answer with quick estimates, the coordinator asks the agents
// of the best few for precise offers, as many as the load monitor allows, and ranks those. Fake
// spaces, a manual clock and the real ranking; the ride task type with a refinement profile the
// test chooses.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Harness
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const PROFILE: RefinementProfile = {
	unit: "road route request",
	budgetPerMinute: 200,
	maxShortlist: 1,
	refineWindowMs: 3_000,
};

interface Harness {
	stores: CoordinatorStores;
	spaces: FakeSpaceService;
	clock: ManualClock;
	runner: TaskRunner;
	errors: unknown[];
}

async function seededHarness(
	profile: RefinementProfile = PROFILE,
	config: TasksConfig = NO_ROUNDS_TASKS_CONFIG,
): Promise<Harness> {
	const stores = createMemoryStores(COORDINATOR);
	await seedParticipants(stores);
	return restartedHarness(
		stores,
		new FakeSpaceService(),
		new ManualClock(START),
		profile,
		config,
	);
}

// A runner on stores, spaces and a clock that may hold an earlier runner's tasks
async function restartedHarness(
	stores: CoordinatorStores,
	spaces: FakeSpaceService,
	clock: ManualClock,
	profile: RefinementProfile = PROFILE,
	config: TasksConfig = NO_ROUNDS_TASKS_CONFIG,
): Promise<Harness> {
	const errors: unknown[] = [];
	const ride: AnyTaskTypeModule = { ...rideTaskType, refinement: profile };
	const runner = new TaskRunner(
		{
			stores,
			spaces,
			router: fakeRouter,
			matching: new WeightedRanking(),
			signer: fakeSigner,
			billing: new BillingRuntime(stores, DEFAULT_BILLING_CONFIG),
			clock,
			modules: new Map<Nsid, AnyTaskTypeModule>([[RIDE_TASK_TYPE, ride]]),
			onError: (error) => errors.push(error),
		},
		config,
	);
	await runner.start();
	return { stores, spaces, clock, runner, errors };
}

async function advance(harness: Harness, durationMs: number): Promise<void> {
	harness.clock.advanceBy(durationMs);
	await harness.runner.settled();
}

// An accept with this pickup time, quick or precise
function offer(
	taskId: TaskId,
	pickupEtaSeconds: number,
	precision: "quick" | "precise",
): AgentOffer {
	return { ...rideOffer(taskId, pickupEtaSeconds), precision };
}

// A request, answered quickly by both taxis: taxi one 60 s, taxi two 90 s
async function quickAnswers(harness: Harness, name: string): Promise<TaskId> {
	const taskId = taskIdFor(name);
	harness.spaces.pushRequest(created(RIDER, `r-${name}`, rideRequest(taskId)));
	await harness.runner.settled();
	harness.spaces.pushOffer(
		created(TAXI_ONE, `one-${name}`, offer(taskId, 60, "quick")),
	);
	harness.spaces.pushOffer(
		created(TAXI_TWO, `two-${name}`, offer(taskId, 90, "quick")),
	);
	await harness.runner.settled();
	return taskId;
}

function refineOf(harness: Harness, taskId: TaskId) {
	return harness.spaces.dispatches.get(`${DOWNTOWN_FEED} ${taskId}`)?.refine;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("two-step offers", () => {
	test("quick offers end in asking the best agent for a precise one, which then decides", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		const taskId = await quickAnswers(harness, "refinebest");

		// Both answered: the best quick offer's agent is asked, and the task waits for it
		assert.equal(harness.spaces.phaseOf(taskId), "collecting");
		assert.deepEqual(refineOf(harness, taskId)?.agents, [TAXI_ONE]);

		// Along the roads it takes taxi one 75 s; taxi two's quick 90 s no longer counts
		harness.spaces.pushOffer(
			created(TAXI_ONE, "one-refinebest", offer(taskId, 75, "precise")),
		);
		await harness.runner.settled();
		assert.equal(harness.spaces.assignments.get(taskId)?.agent, TAXI_ONE);
		const terms = harness.spaces.assignments.get(taskId)?.terms as unknown as {
			pickupEtaSeconds: number;
		};
		assert.equal(terms.pickupEtaSeconds, 75);
		assert.deepEqual(harness.errors, []);
	});

	test("the taxi nearby is asked for the precise offer, not one far away that is a few cents cheaper", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		const taskId = taskIdFor("refinenear");
		harness.spaces.pushRequest(created(RIDER, "r-near", rideRequest(taskId)));
		await harness.runner.settled();
		// Taxi one is 3 min away. Taxi two is 29 min away, 47 cents cheaper and 93 s faster on the
		// trip: with each value scaled between the batch's best and worst, those two small
		// advantages were worth all of the price's and the trip's weight, as much as the 26 min
		const near = offer(taskId, 191, "quick");
		const far = offer(taskId, 1_739, "quick");
		const termsOf = (priceMinor: number, tripDurationSeconds: number) => ({
			$type: "com.hivemind-network.mobility.ride#offer",
			tripDurationSeconds,
			tripDistanceMeters: 10_300,
			price: { amountMinor: priceMinor, currency: "USD" },
			vehicle: { model: "Test car", seats: 4 },
		});
		// The far taxi answers first, so it is not the order of arrival that favours the near one
		harness.spaces.pushOffer(
			created(TAXI_TWO, "two-near", {
				...far,
				payload: { ...termsOf(2_164, 937), pickupEtaSeconds: 1_739 },
			} as unknown as AgentOffer),
		);
		harness.spaces.pushOffer(
			created(TAXI_ONE, "one-near", {
				...near,
				payload: { ...termsOf(2_211, 1_030), pickupEtaSeconds: 191 },
			} as unknown as AgentOffer),
		);
		await harness.runner.settled();

		assert.deepEqual(refineOf(harness, taskId)?.agents, [TAXI_ONE]);
		assert.deepEqual(harness.errors, []);
	});

	test("between the agents asked, the precise offers decide", async (context) => {
		const harness = await seededHarness({ ...PROFILE, maxShortlist: 2 });
		context.after(() => harness.runner.stop());
		const taskId = await quickAnswers(harness, "refinetwo");
		assert.deepEqual(refineOf(harness, taskId)?.agents, [TAXI_ONE, TAXI_TWO]);

		// Taxi one's road is long, taxi two's short
		harness.spaces.pushOffer(
			created(TAXI_ONE, "one-refinetwo", offer(taskId, 300, "precise")),
		);
		harness.spaces.pushOffer(
			created(TAXI_TWO, "two-refinetwo", offer(taskId, 100, "precise")),
		);
		await harness.runner.settled();
		assert.equal(harness.spaces.assignments.get(taskId)?.agent, TAXI_TWO);
		assert.deepEqual(harness.errors, []);
	});

	test("an agent asked that does not answer in time keeps its quick offer", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		const taskId = await quickAnswers(harness, "refinesilent");

		await advance(harness, PROFILE.refineWindowMs - 1);
		assert.equal(harness.spaces.phaseOf(taskId), "collecting");
		await advance(harness, 1);
		assert.equal(harness.spaces.assignments.get(taskId)?.agent, TAXI_ONE);
		assert.deepEqual(harness.errors, []);
	});

	test("once precise offers are asked for, an agent not asked cannot answer any more", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		const taskId = await quickAnswers(harness, "refineown");

		// Both answered early, so taxi one is asked before respondBy. Taxi two was not asked: its
		// precise offer now comes too late, though respondBy has not passed (ADR-013)
		harness.spaces.pushOffer(
			created(TAXI_TWO, "two-refineown", offer(taskId, 10, "precise")),
		);
		await harness.runner.settled();
		await advance(harness, PROFILE.refineWindowMs);
		assert.equal(harness.spaces.assignments.get(taskId)?.agent, TAXI_ONE);
		assert.deepEqual(harness.errors, []);
	});

	test("the quick offers' deadline queued behind the answer that starts the refinement does not end collection", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		const taskId = taskIdFor("refinequeued");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await harness.runner.settled();
		harness.spaces.pushOffer(
			created(TAXI_TWO, "two-refinequeued", offer(taskId, 90, "quick")),
		);
		await harness.runner.settled();

		// Taxi one's quick offer, the last answer, is stored; before the runner checks whether
		// everyone asked has answered, respondBy passes and its deadline queues up behind
		let open = () => {};
		const opened = new Promise<void>((resolve) => {
			open = resolve;
		});
		let arrive = () => {};
		const reached = new Promise<void>((resolve) => {
			arrive = resolve;
		});
		const { tasks } = harness.stores;
		const put = tasks.put.bind(tasks);
		let holding = true;
		tasks.put = async (task) => {
			await put(task);
			if (holding && task.offers.some(({ agent }) => agent === TAXI_ONE)) {
				holding = false;
				arrive();
				await opened;
			}
		};
		harness.spaces.pushOffer(
			created(TAXI_ONE, "one-refinequeued", offer(taskId, 60, "quick")),
		);
		await reached;
		harness.clock.advanceBy(30_000);
		open();
		await harness.runner.settled();

		// The answer asked taxi one for a precise offer; the old deadline does not end that
		assert.equal(harness.spaces.phaseOf(taskId), "collecting");
		assert.deepEqual(refineOf(harness, taskId)?.agents, [TAXI_ONE]);
		harness.spaces.pushOffer(
			created(TAXI_ONE, "one-refinequeued", offer(taskId, 75, "precise")),
		);
		await harness.runner.settled();
		const terms = harness.spaces.assignments.get(taskId)?.terms as unknown as {
			pickupEtaSeconds: number;
		};
		assert.equal(terms.pickupEtaSeconds, 75);
		assert.deepEqual(harness.errors, []);
	});

	test("after a restart, the precise offers asked for before still count against the budget", async () => {
		const profile = { ...PROFILE, budgetPerMinute: 1 };
		const first = await seededHarness(profile);
		const { stores, spaces, clock } = first;
		const before = await quickAnswers(first, "refinebefore");
		assert.deepEqual(refineOf(first, before)?.agents, [TAXI_ONE]);
		await first.runner.stop();

		// The same minute, a new process: the one precise offer the budget allows is spent
		const second = await restartedHarness(stores, spaces, clock, profile);
		const after = await quickAnswers(second, "refineafter");
		assert.equal(refineOf(second, after), undefined);
		assert.equal(spaces.assignments.get(after)?.agent, TAXI_ONE);
		await second.runner.stop();
		assert.deepEqual([...first.errors, ...second.errors], []);
	});

	test("with the budget spent, no one is asked and the quick offers decide", async (context) => {
		const harness = await seededHarness(PROFILE, {
			...NO_ROUNDS_TASKS_CONFIG,
			refinementBudgetsPerMinute: { [RIDE_TASK_TYPE]: 0 },
		});
		context.after(() => harness.runner.stop());
		const taskId = await quickAnswers(harness, "refinebroke");

		assert.equal(refineOf(harness, taskId), undefined);
		assert.equal(harness.spaces.assignments.get(taskId)?.agent, TAXI_ONE);
		assert.deepEqual(harness.errors, []);
	});

	test("precise offers from the start are never asked for again", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		const taskId = taskIdFor("refineprecise");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await harness.runner.settled();
		harness.spaces.pushOffer(
			created(TAXI_ONE, "o1", offer(taskId, 60, "precise")),
		);
		harness.spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 90)));
		await harness.runner.settled();

		assert.equal(refineOf(harness, taskId), undefined);
		assert.equal(harness.spaces.assignments.get(taskId)?.agent, TAXI_ONE);
		assert.deepEqual(harness.errors, []);
	});

	test("two tasks asked the same agent: the round serves the other with a free agent's quick offer", async (context) => {
		const harness = await seededHarness(PROFILE, {
			...NO_ROUNDS_TASKS_CONFIG,
			assignmentIntervalMs: 10_000,
		});
		context.after(() => harness.runner.stop());
		const first = await quickAnswers(harness, "fallbackfirst");
		const second = await quickAnswers(harness, "fallbacksecond");
		assert.deepEqual(refineOf(harness, first)?.agents, [TAXI_ONE]);
		assert.deepEqual(refineOf(harness, second)?.agents, [TAXI_ONE]);
		for (const [taskId, name] of [
			[first, "fallbackfirst"],
			[second, "fallbacksecond"],
		] as const) {
			harness.spaces.pushOffer(
				created(TAXI_ONE, `one-${name}`, offer(taskId, 75, "precise")),
			);
		}
		await harness.runner.settled();

		// Taxi two's quick offers no longer count, but they are the fallback: both tasks are served
		await advance(harness, 10_000);
		const { assignments } = harness.spaces;
		assert.deepEqual(
			new Set([first, second].map((taskId) => assignments.get(taskId)?.agent)),
			new Set([TAXI_ONE, TAXI_TWO]),
		);
		const byTaxiTwo = [first, second].find(
			(taskId) => assignments.get(taskId)?.agent === TAXI_TWO,
		) as TaskId;
		const terms = assignments.get(byTaxiTwo)?.terms as unknown as {
			pickupEtaSeconds: number;
		};
		assert.equal(terms.pickupEtaSeconds, 90);
		assert.deepEqual(harness.errors, []);
	});

	test("without rounds, a task whose asked agent was taken falls back on a free agent's quick offer", async (context) => {
		const harness = await seededHarness();
		context.after(() => harness.runner.stop());
		const first = await quickAnswers(harness, "takenfirst");
		const second = await quickAnswers(harness, "takensecond");
		assert.deepEqual(refineOf(harness, second)?.agents, [TAXI_ONE]);

		// Taxi one's precise offer wins the first task; for the second it is taken
		harness.spaces.pushOffer(
			created(TAXI_ONE, "one-takenfirst", offer(first, 75, "precise")),
		);
		await harness.runner.settled();
		harness.spaces.pushOffer(
			created(TAXI_ONE, "one-takensecond", offer(second, 75, "precise")),
		);
		await harness.runner.settled();
		const { assignments } = harness.spaces;
		assert.equal(assignments.get(first)?.agent, TAXI_ONE);
		assert.equal(assignments.get(second)?.agent, TAXI_TWO);
		assert.deepEqual(harness.errors, []);
	});

	test("with assignment rounds, the precise offers are asked for at once and the round assigns", async (context) => {
		const harness = await seededHarness(PROFILE, {
			...NO_ROUNDS_TASKS_CONFIG,
			assignmentIntervalMs: 10_000,
		});
		context.after(() => harness.runner.stop());
		const taskId = await quickAnswers(harness, "refineround");

		// Asked before the round, without waiting for it
		assert.deepEqual(refineOf(harness, taskId)?.agents, [TAXI_ONE]);
		harness.spaces.pushOffer(
			created(TAXI_ONE, "one-refineround", offer(taskId, 75, "precise")),
		);
		await harness.runner.settled();
		assert.equal(harness.spaces.phaseOf(taskId), "collecting");

		await advance(harness, 10_000);
		assert.equal(harness.spaces.assignments.get(taskId)?.agent, TAXI_ONE);
		assert.deepEqual(harness.errors, []);
	});
});

describe("load monitor", () => {
	const profile: RefinementProfile = {
		...PROFILE,
		budgetPerMinute: 10,
		maxShortlist: 3,
	};

	test("asks up to the profile's maximum while the budget lasts", () => {
		const monitor = new LoadMonitor(new ManualClock(START));
		assert.equal(monitor.shortlistSize(RIDE_TASK_TYPE, profile, 1), 3);
	});

	test("shares what is left of the budget between the tasks waiting", () => {
		const monitor = new LoadMonitor(new ManualClock(START));
		assert.equal(monitor.shortlistSize(RIDE_TASK_TYPE, profile, 4), 2);
		assert.equal(monitor.shortlistSize(RIDE_TASK_TYPE, profile, 20), 0);
	});

	test("counts what it asked for over the last minute", () => {
		const clock = new ManualClock(START);
		const monitor = new LoadMonitor(clock);
		monitor.record(RIDE_TASK_TYPE, 9);
		assert.equal(monitor.askedInWindow(RIDE_TASK_TYPE), 9);
		assert.equal(monitor.shortlistSize(RIDE_TASK_TYPE, profile, 1), 1);
		monitor.record(RIDE_TASK_TYPE, 1);
		assert.equal(monitor.shortlistSize(RIDE_TASK_TYPE, profile, 1), 0);

		// A minute later the budget is back
		clock.advanceBy(60_000);
		assert.equal(monitor.askedInWindow(RIDE_TASK_TYPE), 0);
		assert.equal(monitor.shortlistSize(RIDE_TASK_TYPE, profile, 1), 3);
	});

	test("a reserved shortlist counts at once, and what was not asked for goes back", () => {
		const monitor = new LoadMonitor(new ManualClock(START));
		const settle = monitor.reserve(RIDE_TASK_TYPE, 3);
		assert.equal(monitor.askedInWindow(RIDE_TASK_TYPE), 3);
		assert.equal(monitor.shortlistSize(RIDE_TASK_TYPE, profile, 1), 3);
		assert.equal(monitor.shortlistSize(RIDE_TASK_TYPE, profile, 4), 1);
		settle(1);
		assert.equal(monitor.askedInWindow(RIDE_TASK_TYPE), 1);
	});

	test("a deployment's own budget replaces the task type's", () => {
		const monitor = new LoadMonitor(new ManualClock(START), {
			[RIDE_TASK_TYPE]: 1,
		});
		assert.equal(monitor.shortlistSize(RIDE_TASK_TYPE, profile, 1), 1);
	});
});
