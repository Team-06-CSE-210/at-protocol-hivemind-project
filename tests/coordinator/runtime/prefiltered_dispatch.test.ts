import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_BILLING_CONFIG } from "../../../core/coordinator/config/billing_config.js";
import type { TasksConfig } from "../../../core/coordinator/config/tasks_config.js";
import { createMemoryStores } from "../../../core/coordinator/data/memory_stores.js";
import { ManualClock } from "../../../core/coordinator/library/clock.js";
import { BillingRuntime } from "../../../core/coordinator/runtime/billing.js";
import { TaskRunner } from "../../../core/coordinator/runtime/task_runner.js";
import type { CoordinatorStores } from "../../../core/protocol/interfaces/internal/stores.js";
import type {
	AgentStatus,
	Did,
	GeoPoint,
	TaskId,
} from "../../../core/protocol/interfaces/internal/types.js";
import {
	agentProfile,
	BALBOA_PARK,
	COORDINATOR,
	created,
	DOWNTOWN_FEED,
	decline,
	FakeSpaceService,
	fakeMatching,
	fakeRouter,
	fakeSigner,
	LITTLE_ITALY,
	NO_ROUNDS_TASKS_CONFIG,
	RIDER,
	registration,
	rideOffer,
	rideRequest,
	START,
	seedParticipants,
	TAXI_ONE,
	TAXI_TWO,
	taskIdFor,
} from "../fixtures.js";

// Pre-filtered dispatch (ADR-017): the coordinator names the agents that may answer, from the
// statuses they report into the offer intake, and asks more of them in later batches while none
// takes the task.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Test world
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const TAXI_THREE: Did = "did:plc:taxithree";
const TAXI_FOUR: Did = "did:plc:taxifour";

// Two candidates in the first batch, four in the second and last; a budget nothing reaches
const CONFIG: TasksConfig = {
	...NO_ROUNDS_TASKS_CONFIG,
	candidatesPerTask: 2,
	minCandidatesPerTask: 1,
	searchBatches: 2,
	searchGrowthFactor: 2,
	candidateBudgetPerMinute: 1_000,
};

// A few hundred meters from the pickup, and across town
const NEAR_PICKUP: GeoPoint = { latE7: 327260000, lonE7: -1171690000 };
const FAR_FROM_PICKUP = BALBOA_PARK;

async function harness(config: TasksConfig = CONFIG) {
	const stores: CoordinatorStores = createMemoryStores(COORDINATOR);
	await seedParticipants(stores);
	for (const taxi of [TAXI_THREE, TAXI_FOUR]) {
		await stores.participants.put(registration(taxi, "agent"));
		await stores.publicIndex.apply(created(taxi, "self", agentProfile()));
	}
	const spaces = new FakeSpaceService();
	const clock = new ManualClock(START);
	const errors: unknown[] = [];
	const runner = new TaskRunner(
		{
			stores,
			spaces,
			router: fakeRouter,
			matching: fakeMatching,
			signer: fakeSigner,
			billing: new BillingRuntime(stores, DEFAULT_BILLING_CONFIG),
			clock,
			onError: (error) => errors.push(error),
		},
		config,
	);
	await runner.start();
	const settled = async () => {
		await runner.settled();
		assert.deepEqual(errors, []);
	};
	return {
		spaces,
		stores,
		clock,
		runner,
		errors,
		settled,
		// An agent reports its status into the offer intake
		report: (agent: Did, draft: Partial<AgentStatus>) =>
			spaces.pushOffer(created(agent, "self", status(draft))),
		// The candidates the task's dispatch names
		candidatesOf: (taskId: TaskId) =>
			spaces.dispatches.get(`${DOWNTOWN_FEED} ${taskId}`)?.candidates,
	};
}

function status(draft: Partial<AgentStatus>): AgentStatus {
	return {
		$type: "com.hivemind-network.agent.status",
		operationalStatus: "available",
		updatedAt: START.toISOString() as AgentStatus["updatedAt"],
		...draft,
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("pre-filtered dispatch", () => {
	test("the dispatch names the free taxis nearest the pickup; busy ones are left out, those without a status come last", async (context) => {
		const world = await harness({ ...CONFIG, candidatesPerTask: 3 });
		context.after(() => world.runner.stop());
		world.report(TAXI_ONE, { position: FAR_FROM_PICKUP });
		world.report(TAXI_TWO, { position: NEAR_PICKUP });
		world.report(TAXI_THREE, {
			operationalStatus: "busy",
			position: LITTLE_ITALY,
		});
		const taskId = taskIdFor("nearest");
		world.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await world.settled();

		assert.deepEqual(world.candidatesOf(taskId), [
			TAXI_TWO,
			TAXI_ONE,
			TAXI_FOUR,
		]);
		assert.deepEqual(world.spaces.lastState(taskId)?.search, {
			batch: 1,
			batches: 2,
			candidates: 3,
		});
	});

	test("only the taxis the dispatch names may answer, and collection ends once they all have", async (context) => {
		const world = await harness();
		context.after(() => world.runner.stop());
		world.report(TAXI_ONE, { position: NEAR_PICKUP });
		world.report(TAXI_TWO, { position: NEAR_PICKUP });
		world.report(TAXI_THREE, { position: FAR_FROM_PICKUP });
		world.report(TAXI_FOUR, { position: FAR_FROM_PICKUP });
		const taskId = taskIdFor("namedonly");
		world.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await world.settled();
		assert.deepEqual(world.candidatesOf(taskId), [TAXI_ONE, TAXI_TWO]);

		// Taxi three is not named: its offer does not count
		world.spaces.pushOffer(created(TAXI_THREE, "o3", rideOffer(taskId, 30)));
		await world.settled();
		const task = await world.stores.tasks.get(taskId);
		assert.deepEqual(task?.offers, []);

		// Both named taxis answer: collection ends without waiting for respondBy
		world.spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 120)));
		world.spaces.pushOffer(created(TAXI_TWO, "d2", decline(taskId)));
		await world.settled();
		assert.equal(world.spaces.phaseOf(taskId), "assigned");
		assert.equal(world.spaces.assignments.get(taskId)?.agent, TAXI_ONE);
	});

	test("a batch no taxi takes widens the search; after the last, the task ends in noOffers with its search done", async (context) => {
		const world = await harness();
		context.after(() => world.runner.stop());
		world.report(TAXI_ONE, { position: NEAR_PICKUP });
		world.report(TAXI_TWO, { position: NEAR_PICKUP });
		world.report(TAXI_THREE, { position: FAR_FROM_PICKUP });
		const taskId = taskIdFor("widens");
		world.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await world.settled();
		const firstRespondBy = world.spaces.lastState(taskId)?.respondBy;

		// Both taxis of the first batch decline, a few seconds in
		world.clock.advanceBy(5_000);
		world.spaces.pushOffer(created(TAXI_ONE, "d1", decline(taskId)));
		world.spaces.pushOffer(created(TAXI_TWO, "d2", decline(taskId)));
		await world.settled();
		assert.equal(world.spaces.phaseOf(taskId), "collecting");
		assert.deepEqual(world.candidatesOf(taskId), [
			TAXI_ONE,
			TAXI_TWO,
			TAXI_THREE,
			TAXI_FOUR,
		]);
		assert.deepEqual(world.spaces.lastState(taskId)?.search, {
			batch: 2,
			batches: 2,
			candidates: 4,
		});
		// The second batch gets an answer window of its own
		assert.notEqual(world.spaces.lastState(taskId)?.respondBy, firstRespondBy);

		// It ends without a taxi too: taxi three declines, taxi four never answers
		world.spaces.pushOffer(created(TAXI_THREE, "d3", decline(taskId)));
		await world.settled();
		assert.equal(world.spaces.phaseOf(taskId), "collecting");
		world.clock.advanceBy(60_000);
		await world.settled();
		assert.equal(world.spaces.phaseOf(taskId), "noOffers");
		assert.deepEqual(world.spaces.lastState(taskId)?.search, {
			batch: 2,
			batches: 2,
			candidates: 4,
		});
		assert.equal(world.candidatesOf(taskId), undefined);
	});

	test("a request that keeps searching starts at the widest batch", async (context) => {
		const world = await harness();
		context.after(() => world.runner.stop());
		const taskId = taskIdFor("widest");
		world.spaces.pushRequest(
			created(RIDER, "r1", { ...rideRequest(taskId), widestSearch: true }),
		);
		await world.settled();
		assert.deepEqual(world.spaces.lastState(taskId)?.search, {
			batch: 2,
			batches: 2,
			candidates: 4,
		});
	});

	test("with assignment rounds, a batch with no taxi to add still waits its round, and its call is not written again", async (context) => {
		const world = await harness({ ...CONFIG, assignmentIntervalMs: 10_000 });
		context.after(() => world.runner.stop());
		const writes: string[] = [];
		const writeDispatch = world.spaces.writeDispatch.bind(world.spaces);
		world.spaces.writeDispatch = async (feed, dispatch) => {
			writes.push((dispatch.candidates ?? []).join(","));
			await writeDispatch(feed, dispatch);
		};
		world.report(TAXI_ONE, { position: NEAR_PICKUP });
		world.report(TAXI_TWO, { position: FAR_FROM_PICKUP });
		for (const taxi of [TAXI_THREE, TAXI_FOUR]) {
			world.report(taxi, { operationalStatus: "busy" });
		}
		const taskId = taskIdFor("pacedsearch");
		world.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await world.settled();
		world.spaces.pushOffer(created(TAXI_ONE, "d1", decline(taskId)));
		world.spaces.pushOffer(created(TAXI_TWO, "d2", decline(taskId)));
		await world.settled();
		// Everyone asked has answered; the round ends the batch, not the answers
		assert.equal(world.spaces.lastState(taskId)?.search?.batch, 1);

		// The first round: batch 2 finds no free taxi to add, and runs all the same
		world.clock.advanceBy(10_000);
		await world.settled();
		assert.equal(world.spaces.phaseOf(taskId), "collecting");
		assert.deepEqual(world.spaces.lastState(taskId)?.search, {
			batch: 2,
			batches: 2,
			candidates: 2,
		});
		// The second round: the last batch found no taker either
		world.clock.advanceBy(10_000);
		await world.settled();
		assert.equal(world.spaces.phaseOf(taskId), "noOffers");
		// One call for offers, written once: the batch that asked no one new did not write it again
		assert.deepEqual(writes, [`${TAXI_ONE},${TAXI_TWO}`]);
	});

	test("with assignment rounds, a batch with no taxi to add ends at the next round, though a taxi asked before never answered", async (context) => {
		const world = await harness({ ...CONFIG, assignmentIntervalMs: 10_000 });
		context.after(() => world.runner.stop());
		world.report(TAXI_ONE, { position: NEAR_PICKUP });
		world.report(TAXI_TWO, { position: FAR_FROM_PICKUP });
		for (const taxi of [TAXI_THREE, TAXI_FOUR]) {
			world.report(taxi, { operationalStatus: "busy" });
		}
		const taskId = taskIdFor("silenttaxi");
		world.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await world.settled();
		// One taxi declines, the other never answers: the first batch runs its 30 s window
		world.spaces.pushOffer(created(TAXI_ONE, "d1", decline(taskId)));
		await world.settled();
		for (let round = 0; round < 3; round++) {
			world.clock.advanceBy(10_000);
			await world.settled();
		}
		assert.equal(world.spaces.lastState(taskId)?.search?.batch, 2);
		assert.equal(world.spaces.phaseOf(taskId), "collecting");

		// Batch 2 adds no one, so it waits for no one: the next round ends the search
		world.clock.advanceBy(10_000);
		await world.settled();
		assert.equal(world.spaces.phaseOf(taskId), "noOffers");
	});

	test("with assignment rounds and no free taxi yet, the search runs its rounds, and asks a taxi freed meanwhile", async (context) => {
		const world = await harness({ ...CONFIG, assignmentIntervalMs: 10_000 });
		context.after(() => world.runner.stop());
		for (const taxi of [TAXI_ONE, TAXI_TWO, TAXI_THREE, TAXI_FOUR]) {
			world.report(taxi, { operationalStatus: "busy" });
		}
		const taskId = taskIdFor("nofreeyet");
		world.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await world.settled();
		assert.equal(world.spaces.phaseOf(taskId), "collecting");
		// A call that names no one is not written
		assert.equal(world.candidatesOf(taskId), undefined);

		world.report(TAXI_TWO, { position: NEAR_PICKUP });
		world.clock.advanceBy(10_000);
		await world.settled();
		assert.deepEqual(world.candidatesOf(taskId), [TAXI_TWO]);
		world.spaces.pushOffer(created(TAXI_TWO, "o1", rideOffer(taskId, 60)));
		await world.settled();
		world.clock.advanceBy(10_000);
		await world.settled();
		assert.equal(world.spaces.assignments.get(taskId)?.agent, TAXI_TWO);
	});

	test("without assignment rounds and no free taxi to ask, the task ends in noOffers at once", async (context) => {
		const world = await harness();
		context.after(() => world.runner.stop());
		for (const taxi of [TAXI_ONE, TAXI_TWO, TAXI_THREE, TAXI_FOUR]) {
			world.report(taxi, { operationalStatus: "busy" });
		}
		const taskId = taskIdFor("nofree");
		world.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await world.settled();
		assert.equal(world.spaces.phaseOf(taskId), "noOffers");
		assert.deepEqual(world.spaces.lastState(taskId)?.search, {
			batch: 2,
			batches: 2,
			candidates: 0,
		});
		assert.equal(world.candidatesOf(taskId), undefined);
	});

	test("past the budget a batch names fewer taxis, never fewer than its minimum", async (context) => {
		// One batch only, so the first two tasks ask no one more when their windows end
		const world = await harness({
			...CONFIG,
			candidatesPerTask: 3,
			candidateBudgetPerMinute: 2,
			searchBatches: 1,
		});
		context.after(() => world.runner.stop());
		const first = taskIdFor("budgetfirst");
		const second = taskIdFor("budgetsecond");
		world.spaces.pushRequest(created(RIDER, "r1", rideRequest(first)));
		world.spaces.pushRequest(created(RIDER, "r2", rideRequest(second)));
		await world.settled();
		assert.equal(world.candidatesOf(first)?.length, 2);
		assert.equal(world.candidatesOf(second)?.length, 1);

		// A minute later the budget is there again
		world.clock.advanceBy(61_000);
		const third = taskIdFor("budgetthird");
		world.spaces.pushRequest(created(RIDER, "r3", rideRequest(third)));
		await world.settled();
		assert.equal(world.candidatesOf(third)?.length, 2);
	});

	test("a status too old counts as unknown", async (context) => {
		const world = await harness({ ...CONFIG, candidatesPerTask: 4 });
		context.after(() => world.runner.stop());
		world.report(TAXI_FOUR, { position: NEAR_PICKUP });
		world.clock.advanceBy(CONFIG.statusMaxAgeMs + 1);
		world.report(TAXI_THREE, { position: FAR_FROM_PICKUP });
		const taskId = taskIdFor("oldstatus");
		world.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await world.settled();
		// Taxi three's status is known; the others' are unknown, in a fixed order (by DID)
		assert.deepEqual(world.candidatesOf(taskId), [
			TAXI_THREE,
			TAXI_FOUR,
			TAXI_ONE,
			TAXI_TWO,
		]);
	});
});
