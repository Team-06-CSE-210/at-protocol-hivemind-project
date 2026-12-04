import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { TID } from "@atproto/common-web";
import { l } from "@atproto/lex";
import { DEFAULT_BILLING_CONFIG } from "../../../core/coordinator/config/billing_config.js";
import { DEFAULT_TASKS_CONFIG } from "../../../core/coordinator/config/tasks_config.js";
import { BillingRuntime } from "../../../core/coordinator/runtime/billing.js";
import { TaskRunner } from "../../../core/coordinator/runtime/task_runner.js";
import { LocalSimGateway } from "../../../core/protocol/communication/in_memory/at_gateway_localsim.js";
import * as hivemind from "../../../core/protocol/generated/com/hivemind-network.js";
import type {
	AgentOffer,
	TaskId,
	TaskState,
} from "../../../core/protocol/interfaces/internal/types.js";
import { taskSpaceRef } from "../../../core/protocol/protocol_config/space_definition.js";
import { HivemindRequester } from "../../../hivemind_sdk/hivemind_requester.js";
import { eventually } from "../../gateway/gateway_contract.js";
import { createOfferRoutingWorld } from "../../hivemind_sdk/offer_routing_world.js";
import {
	COORDINATOR,
	decline,
	FakeSpaceService,
	fakeMatching,
	fakeRouter,
	fakeSigner,
	RIDER,
	rideOffer,
	rideRequest,
	TAXI_ONE,
	TAXI_TWO,
	taskIdFor,
} from "../fixtures.js";

// K3 and K6 against the coordinator: the requester SDK writes a request, the TaskRunner opens the
// task through AtprotoSpaces (request intake, task space, assignment), the two seeded taxis answer
// in the offer intake, and the winner reports progress. Everything runs on the in-memory network
// with the coordinator's access checks; only dispatching into feed spaces (S3) is the fake.

async function followingHarness(t: TestContext) {
	const world = await createOfferRoutingWorld();
	const errors: unknown[] = [];

	// Everything but the feed spaces from AtprotoSpaces
	const spaces = new FakeSpaceService();
	spaces.watchRequestIntake = world.spaces.watchRequestIntake.bind(
		world.spaces,
	);
	spaces.watchOfferIntake = world.spaces.watchOfferIntake.bind(world.spaces);
	spaces.createTaskSpace = world.spaces.createTaskSpace.bind(world.spaces);
	spaces.writeTaskState = world.spaces.writeTaskState.bind(world.spaces);
	spaces.assign = world.spaces.assign.bind(world.spaces);
	spaces.watchTaskSpace = world.spaces.watchTaskSpace.bind(world.spaces);

	const runner = new TaskRunner(
		{
			stores: world.stores,
			spaces,
			router: fakeRouter,
			matching: fakeMatching,
			signer: fakeSigner,
			billing: new BillingRuntime(world.stores, DEFAULT_BILLING_CONFIG),
			clock: world.clock,
			onError: (error) => {
				errors.push(error);
			},
		},
		DEFAULT_TASKS_CONFIG,
	);
	t.after(() => runner.stop());
	await runner.start();

	// The rider uses the coordinator's clock, so selectBy means the same to both
	const requester = new HivemindRequester({
		coordinator: COORDINATOR,
		gateway: new LocalSimGateway(world.network, RIDER),
		now: () => world.clock.now(),
	});
	const otherTaxi = new LocalSimGateway(world.network, TAXI_TWO);

	// Answer as an agent would, in the offer intake under a fresh record key
	const answer = async (gateway: LocalSimGateway, offer: AgentOffer) => {
		await gateway.putSpaceRecord(
			world.intake,
			hivemind.agent.offer.$nsid,
			TID.nextStr(),
			l.asUnknown$TypedObject(offer),
		);
		await runner.settled();
	};
	// Report progress as the assigned agent, in the task space under a TID
	const report = (taskId: TaskId, status: "enRoute" | "completed") =>
		world.taxi.putSpaceRecord(
			taskSpaceRef(COORDINATOR, taskId),
			hivemind.agent.progress.$nsid,
			TID.nextStr(),
			l.asUnknown$TypedObject({
				$type: hivemind.agent.progress.$nsid,
				status,
				createdAt: l.toDatetimeString(world.clock.now()),
			}),
		);
	return {
		...world,
		runner,
		spaces,
		errors,
		requester,
		otherTaxi,
		answer,
		report,
	};
}

test("a requester follows its ride from collecting to completed through the coordinator", async (t) => {
	const { runner, spaces, errors, requester, otherTaxi, answer, report, taxi } =
		await followingHarness(t);
	const { payload } = rideRequest(taskIdFor("unused"));

	// 1. Request: the coordinator creates the task space and dispatches the coarsened request
	const task = await requester.request(payload);
	t.after(() => task.close());
	const phases: string[] = [];
	const agents: string[] = [];
	const progress: string[] = [];
	task.onState(({ phase }) => phases.push(phase));
	task.onAssignment(({ agent }) => agents.push(agent));
	task.onProgress(({ status }) => progress.push(status));
	await runner.settled();
	await task.ready;
	await eventually(() => assert.deepEqual(phases, ["collecting"]));
	assert.equal(spaces.dispatches.size, 1);

	// 2. Offers: every eligible taxi answers, so collection ends before respondBy
	await answer(taxi, rideOffer(task.taskId, 180));
	await answer(otherTaxi, decline(task.taskId));
	await eventually(() => assert.deepEqual(phases, ["collecting", "assigned"]));
	await eventually(() => assert.deepEqual(agents, [TAXI_ONE]));

	// 3. Progress from the winner; its final report completes the task
	await report(task.taskId, "enRoute");
	await report(task.taskId, "completed");
	await runner.settled();
	await eventually(() => {
		assert.deepEqual(phases, ["collecting", "assigned", "completed"]);
		assert.deepEqual(progress, ["enRoute", "completed"]);
	});
	assert.deepEqual(errors, []);
});

test("a requester picks one of the ranked options before selectBy", async (t) => {
	const { runner, errors, requester, otherTaxi, answer, taxi, clock } =
		await followingHarness(t);
	const { payload } = rideRequest(taskIdFor("unused"));

	const task = await requester.request(payload, { selectionMode: "choose" });
	t.after(() => task.close());
	await runner.settled();
	await task.ready;
	await answer(taxi, rideOffer(task.taskId, 180));
	await answer(otherTaxi, rideOffer(task.taskId, 240));

	// Both offers are ranked; the rider takes the slower one
	const states: TaskState[] = [];
	task.onState((state) => states.push(state));
	await eventually(() =>
		assert.equal(states.at(-1)?.phase, "awaitingSelection"),
	);
	const options = states.at(-1)?.options ?? [];
	assert.deepEqual(
		options.map(({ agent }) => agent),
		[TAXI_ONE, TAXI_TWO],
	);
	clock.advanceBy(30_000);
	await task.select(options[1].optionId);
	await eventually(async () => {
		await runner.settled();
		assert.equal(states.at(-1)?.phase, "assigned");
		assert.equal(states.at(-1)?.assignedAgent, TAXI_TWO);
	});
	assert.deepEqual(errors, []);
});
