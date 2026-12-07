import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { P256Keypair } from "@atproto/crypto";
import type { DidDocument } from "@atproto/identity";
import { l } from "@atproto/lex";
import {
	P256AttestationSigner,
	type UnsignedAssignment,
} from "../../core/coordinator/authentication/attestation_signer.js";
import { DEFAULT_BILLING_CONFIG } from "../../core/coordinator/config/billing_config.js";
import { BillingRuntime } from "../../core/coordinator/runtime/billing.js";
import { TaskRunner } from "../../core/coordinator/runtime/task_runner.js";
import { LocalSimGateway } from "../../core/protocol/communication/in_memory/at_gateway_localsim.js";
import * as hivemind from "../../core/protocol/generated/com/hivemind-network.js";
import {
	type RecordChange,
	SpaceAccessDeniedError,
} from "../../core/protocol/interfaces/internal/atproto_gateway.js";
import type { OfferAnswer } from "../../core/protocol/interfaces/internal/client_lib.js";
import type {
	AgentOffer,
	Assignment,
	AtUri,
	Dispatch,
	TaskId,
	TypedObject,
} from "../../core/protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../../core/protocol/protocol_config/coordinator_service.js";
import {
	feedSpaceRef,
	taskSpaceRef,
} from "../../core/protocol/protocol_config/space_definition.js";
import { DEFAULT_ASSIGNMENT_CONFIG } from "../../hivemind_sdk/assignment_config.js";
import { DidAttestationVerifier } from "../../hivemind_sdk/attestation_verifier.js";
import {
	AgentAssignmentRunner,
	type AgentAssignmentRunnerDependencies,
	AgentOfferRouter,
	type AgentOfferRouterDependencies,
	HivemindAgent,
} from "../../hivemind_sdk/hivemind_agent.js";
import {
	agentProfile,
	COORDINATOR,
	created,
	DOWNTOWN_FEED,
	FakeSpaceService,
	FEED_OWNER,
	fakeMatching,
	fakeRouter,
	feedDeclaration,
	NO_ROUNDS_TASKS_CONFIG,
	OPERATOR,
	PRIVATE_FEED,
	RIDER,
	rideOffer,
	rideRequest,
	START,
	TAXI_ONE,
	TAXI_TWO,
	taskIdFor,
} from "../coordinator/fixtures.js";
import { eventually } from "../gateway/gateway_contract.js";
import { createOfferRoutingWorld } from "./offer_routing_world.js";

// Follow dispatches through LocalSimGateway; do not replace the Gateway with a recording fake.

async function harness(overrides: Partial<AgentOfferRouterDependencies> = {}) {
	const world = await createOfferRoutingWorld();
	const errors: unknown[] = [];
	const sent: AgentOffer[] = [];
	let decisions = 0;
	const dependencies: AgentOfferRouterDependencies = {
		gateway: world.taxi,
		coordinator: COORDINATOR,
		feeds: [DOWNTOWN_FEED],
		behavior: {
			onDispatch: async (dispatch) => {
				decisions++;
				const { payload } = rideOffer(dispatch.taskId, 180);
				assert.ok(payload);
				return {
					decision: "accept",
					payload,
				};
			},
		},
		now: () => world.clock.now(),
		onError: (error) => {
			errors.push(error);
		},
		onSent: (offer) => {
			sent.push(offer);
		},
		sleep: async () => {},
		...overrides,
	};
	const router = new AgentOfferRouter(dependencies);
	return {
		...world,
		dependencies,
		router,
		errors,
		sent,
		decisions: () => decisions,
	};
}

test("replays an existing dispatch, writes a validated offer, and ignores repeat deliveries", async (t) => {
	const world = await harness();
	t.after(() => world.router.stop());
	await world.publish();
	await world.router.start();
	await eventually(() => assert.equal(world.sent.length, 1));
	await world.publish();
	await world.router.settled();
	assert.equal(world.decisions(), 1);
	assert.equal(world.sent.length, 1);
	const received: AgentOffer[] = [];
	const stop = await world.spaces.watchOfferIntake((change) => {
		received.push(hivemind.agent.offer.main.parse(change.record));
	});
	t.after(stop);
	await eventually(() => assert.equal(received.length, 1));
	assert.equal(received[0].taskId, world.dispatch.taskId);
	assert.equal(received[0].decision, "accept");
	assert.deepEqual(world.errors, []);
	assert.deepEqual(world.network.hiddenWrites, []);
	await assert.rejects(
		world.taxi.watchSpace(world.intake, () => {}),
		SpaceAccessDeniedError,
	);
});

test("makes a quick accept precise when a dispatch's refine names the agent, once, under the same key", async (t) => {
	let refined = 0;
	const world = await harness({
		self: TAXI_ONE,
		// Methods that read their own object, as a class's would: onRefine is called on it
		behavior: {
			preciseSeconds: 240,
			async onDispatch(dispatch: Dispatch): Promise<OfferAnswer> {
				const { payload } = rideOffer(dispatch.taskId, 180);
				assert.ok(payload);
				return { decision: "accept", payload, precision: "quick" };
			},
			async onRefine(dispatch: Dispatch): Promise<OfferAnswer> {
				refined++;
				const { payload } = rideOffer(dispatch.taskId, this.preciseSeconds);
				assert.ok(payload);
				return { decision: "accept", payload };
			},
		} as AgentOfferRouterDependencies["behavior"] & { preciseSeconds: number },
	});
	t.after(() => world.router.stop());
	const received: { rkey: string; offer: AgentOffer }[] = [];
	const stop = await world.spaces.watchOfferIntake((change) => {
		received.push({
			rkey: change.rkey,
			offer: hivemind.agent.offer.main.parse(change.record),
		});
	});
	t.after(stop);
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(received.length, 1));
	assert.equal(received[0].offer.precision, "quick");

	// Past the quick offers' respondBy, the coordinator asks taxi two and taxi one
	world.clock.advanceBy(31_000);
	const asking: Dispatch = {
		...world.dispatch,
		refine: {
			agents: [TAXI_TWO, TAXI_ONE],
			respondBy: l.toDatetimeString(new Date(START.getTime() + 34_000)),
		},
	};
	await world.publish(asking);
	await eventually(() => assert.equal(received.length, 2));
	assert.equal(received[1].rkey, received[0].rkey);
	assert.equal(received[1].offer.precision, "precise");
	assert.equal(
		(received[1].offer.payload as { pickupEtaSeconds?: number })
			.pickupEtaSeconds,
		240,
	);

	// Asked again, it does not answer twice
	await world.publish(asking);
	await world.router.settled();
	assert.equal(refined, 1);
	assert.deepEqual(world.errors, []);
});

test("does not answer a refinement that names another agent, or whose respondBy has passed", async (t) => {
	let refined = 0;
	const world = await harness({
		self: TAXI_ONE,
		behavior: {
			onDispatch: async (dispatch) => {
				const { payload } = rideOffer(dispatch.taskId, 180);
				assert.ok(payload);
				return { decision: "accept", payload, precision: "quick" };
			},
			onRefine: async () => {
				refined++;
				return { decision: "decline", declineReason: "other" };
			},
		},
	});
	t.after(() => world.router.stop());
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(world.sent.length, 1));

	await world.publish({
		...world.dispatch,
		refine: {
			agents: [TAXI_TWO],
			respondBy: l.toDatetimeString(new Date(START.getTime() + 34_000)),
		},
	});
	world.clock.advanceBy(40_000);
	await world.publish({
		...world.dispatch,
		refine: {
			agents: [TAXI_ONE],
			respondBy: l.toDatetimeString(new Date(START.getTime() + 34_000)),
		},
	});
	await world.router.settled();
	assert.equal(refined, 0);
	assert.equal(world.sent.length, 1);
	assert.deepEqual(world.errors, []);
});

test("refuses a quick offer from a behavior that cannot make it precise", async (t) => {
	const world = await harness({
		behavior: {
			onDispatch: async (dispatch) => {
				const { payload } = rideOffer(dispatch.taskId, 180);
				assert.ok(payload);
				return { decision: "accept", payload, precision: "quick" };
			},
		},
	});
	t.after(() => world.router.stop());
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(world.errors.length, 1));
	assert.match(String(world.errors[0]), /quick offer needs onRefine/);
	assert.equal(world.sent.length, 0);
});

// A behavior that answers 180 s quickly and 240 s precisely, counting its refinements
function twoStepBehavior(counter: { refined: number }) {
	return {
		onDispatch: async (dispatch: Dispatch): Promise<OfferAnswer> => {
			const { payload } = rideOffer(dispatch.taskId, 180);
			assert.ok(payload);
			return { decision: "accept", payload, precision: "quick" };
		},
		onRefine: async (dispatch: Dispatch): Promise<OfferAnswer> => {
			counter.refined++;
			const { payload } = rideOffer(dispatch.taskId, 240);
			assert.ok(payload);
			return { decision: "accept", payload };
		},
	};
}

// The dispatch of the offer routing world, now asking taxi one for a precise offer until 34 s
function askingTaxiOne(world: { dispatch: Dispatch }): Dispatch {
	return {
		...world.dispatch,
		refine: {
			agents: [TAXI_ONE],
			respondBy: l.toDatetimeString(new Date(START.getTime() + 34_000)),
		},
	};
}

test("answers a refinement asked while the quick offer's write failed in the end", async (t) => {
	const counter = { refined: 0 };
	const world = await harness({
		self: TAXI_ONE,
		behavior: twoStepBehavior(counter),
	});
	t.after(() => world.router.stop());
	// Every write of the quick offer reaches the intake but is reported as failed; the
	// coordinator asks for the precise offer while the first is still running
	let sawRefine = false;
	world.dependencies.gateway = {
		watchSpace: (space, onChange) =>
			world.taxi.watchSpace(space, (change) => {
				onChange(change);
				sawRefine ||=
					(change.record as Dispatch | undefined)?.refine !== undefined;
			}),
		deleteSpaceRecord: world.taxi.deleteSpaceRecord.bind(world.taxi),
		putSpaceRecord: async (space, collection, rkey, record) => {
			await world.taxi.putSpaceRecord(space, collection, rkey, record);
			if ((record as unknown as AgentOffer).precision !== "quick") {
				return;
			}
			if (!sawRefine) {
				await world.publish(askingTaxiOne(world));
				await eventually(() => assert.ok(sawRefine));
			}
			throw new Error("lost write acknowledgement");
		},
	};
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(world.errors.length, 1));
	await world.router.settled();

	// The write's failure is reported, and the precise offer was written all the same
	assert.match(String(world.errors[0]), /lost write acknowledgement/);
	assert.equal(counter.refined, 1);
	assert.equal(world.sent.at(-1)?.precision, "precise");
});

test("writes a precise offer whose writes failed again on a later delivery, without asking twice", async (t) => {
	const counter = { refined: 0 };
	const world = await harness({
		self: TAXI_ONE,
		behavior: twoStepBehavior(counter),
	});
	t.after(() => world.router.stop());
	let failPrecise = true;
	world.dependencies.gateway = {
		watchSpace: world.taxi.watchSpace.bind(world.taxi),
		deleteSpaceRecord: world.taxi.deleteSpaceRecord.bind(world.taxi),
		putSpaceRecord: async (space, collection, rkey, record) => {
			if (
				failPrecise &&
				(record as unknown as AgentOffer).precision === "precise"
			) {
				throw new Error("offline");
			}
			await world.taxi.putSpaceRecord(space, collection, rkey, record);
		},
	};
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(world.sent.length, 1));
	world.clock.advanceBy(31_000);
	await world.publish(askingTaxiOne(world));
	await eventually(() => assert.equal(world.errors.length, 1));
	await world.router.settled();
	assert.equal(world.sent.length, 1);

	// The coordinator writes the dispatch again before the refinement's respondBy
	failPrecise = false;
	await world.publish(askingTaxiOne(world));
	await eventually(() => assert.equal(world.sent.length, 2));
	assert.equal(world.sent[1].precision, "precise");
	assert.equal(counter.refined, 1);
});

test("routes a decline and withdraws it by deleting the offer", async (t) => {
	const world = await harness({
		behavior: {
			onDispatch: async () => ({ decision: "decline", declineReason: "busy" }),
		},
	});
	t.after(() => world.router.stop());
	const actions: string[] = [];
	const stop = await world.spaces.watchOfferIntake((change) => {
		actions.push(change.action);
	});
	t.after(stop);
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(world.sent.length, 1));
	assert.equal(world.sent[0].decision, "decline");
	assert.equal(world.sent[0].declineReason, "busy");
	await world.router.withdraw(world.dispatch.taskId);
	await eventually(() => assert.deepEqual(actions, ["create", "delete"]));
});

for (const close of ["deadline update", "deletion", "stop"] as const) {
	test(`suppresses a pending decision after ${close}`, async (t) => {
		let finish: (answer: OfferAnswer) => void = () => {};
		let started = false;
		const decision = new Promise<OfferAnswer>((resolve) => {
			finish = resolve;
		});
		const world = await harness({
			behavior: {
				onDispatch: () => {
					started = true;
					return decision;
				},
			},
		});
		t.after(async () => {
			finish({ decision: "decline" });
			await world.router.stop();
		});
		await world.router.start();
		await world.publish();
		await eventually(() => assert.equal(started, true));
		let stopping: Promise<void> | undefined;
		if (close === "deadline update") {
			await world.publish({
				...world.dispatch,
				respondBy: l.toDatetimeString(START),
			});
		} else if (close === "deletion") {
			await world.coordinator.deleteSpaceRecord(
				world.feed,
				hivemind.coordinator.dispatch.$nsid,
				world.dispatch.taskId,
			);
		} else {
			stopping = world.router.stop();
		}
		finish({ decision: "decline" });
		await stopping;
		await world.router.settled();
		assert.equal(world.sent.length, 0);
		assert.deepEqual(world.errors, []);
	});
}

test("uses an extended deadline when an operator decision finishes after the original one", async (t) => {
	let finish: (answer: OfferAnswer) => void = () => {};
	let started = false;
	const decision = new Promise<OfferAnswer>((resolve) => {
		finish = resolve;
	});
	const world = await harness({
		behavior: {
			onDispatch: () => {
				started = true;
				return decision;
			},
		},
	});
	t.after(async () => {
		finish({ decision: "decline" });
		await world.router.stop();
	});
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(started, true));
	await world.publish({
		...world.dispatch,
		respondBy: l.toDatetimeString(new Date(START.getTime() + 60_000)),
	});
	world.clock.advanceBy(31_000);
	finish({ decision: "decline" });
	await world.router.settled();
	assert.equal(world.sent.length, 1);
});

test("automatically retries a failed write with the same decision and record key", async (t) => {
	const world = await harness();
	t.after(() => world.router.stop());
	const keys: string[] = [];
	world.dependencies.gateway = {
		watchSpace: world.taxi.watchSpace.bind(world.taxi),
		deleteSpaceRecord: world.taxi.deleteSpaceRecord.bind(world.taxi),
		putSpaceRecord: async (space, collection, rkey, record) => {
			keys.push(rkey);
			// Simulate a write that succeeded, but whose acknowledgement was lost
			await world.taxi.putSpaceRecord(space, collection, rkey, record);
			if (keys.length === 1) {
				throw new Error("lost write acknowledgement");
			}
		},
	};
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(world.sent.length, 1));
	assert.equal(keys.length, 2);
	assert.equal(keys[0], keys[1]);
	assert.equal(world.decisions(), 1);
	assert.deepEqual(world.errors, []);
});

test("keeps the offer through failed and empty key generation", async (t) => {
	let attempts = 0;
	const world = await harness({
		createRkey: () => {
			attempts++;
			if (attempts === 1) {
				throw new Error("key generator unavailable");
			}
			return attempts === 2 ? "" : "3m5abcde23456";
		},
	});
	t.after(() => world.router.stop());
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(world.sent.length, 1));
	assert.equal(attempts, 3);
	assert.equal(world.decisions(), 1);
});

test("bounds failed writes and reports the failure", async (t) => {
	const world = await harness();
	t.after(() => world.router.stop());
	let attempts = 0;
	world.dependencies.gateway = {
		watchSpace: world.taxi.watchSpace.bind(world.taxi),
		deleteSpaceRecord: world.taxi.deleteSpaceRecord.bind(world.taxi),
		putSpaceRecord: async () => {
			attempts++;
			throw new Error("offline");
		},
	};
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(world.errors.length, 1));
	assert.equal(attempts, 3);
	assert.equal(world.decisions(), 1);
});

test("rechecks the deadline before retrying a failed write", async (t) => {
	const world = await harness();
	t.after(() => world.router.stop());
	let attempts = 0;
	world.dependencies.gateway = {
		watchSpace: world.taxi.watchSpace.bind(world.taxi),
		deleteSpaceRecord: world.taxi.deleteSpaceRecord.bind(world.taxi),
		putSpaceRecord: async () => {
			attempts++;
			throw new Error("offline");
		},
	};
	world.dependencies.sleep = async () => {
		world.clock.advanceBy(30_000);
	};
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(attempts, 1));
	await world.router.settled();
	assert.equal(attempts, 1);
	assert.equal(world.sent.length, 0);
});

test("ignores expired or invalid dispatches and rejects accepts without terms", async (t) => {
	const world = await harness();
	t.after(() => world.router.stop());
	await world.router.start();
	await world.publish({
		...world.dispatch,
		respondBy: l.toDatetimeString(START),
	});
	await world.coordinator.putSpaceRecord(
		world.feed,
		hivemind.coordinator.dispatch.$nsid,
		"invalid",
		l.asUnknown$TypedObject({ $type: hivemind.coordinator.dispatch.$nsid }),
	);
	await world.router.settled();
	assert.equal(world.decisions(), 0);
	world.dependencies.behavior = {
		onDispatch: async () => ({ decision: "accept" }) as OfferAnswer,
	};
	await world.publish();
	await eventually(() => assert.equal(world.errors.length, 1));
	assert.equal(world.sent.length, 0);
});

for (const refused of ["another task type", "too few seats"] as const) {
	test(`reports and does not write an accept with ${refused}`, async (t) => {
		const world = await harness();
		t.after(() => world.router.stop());
		const { payload } = rideOffer(world.dispatch.taskId, 180);
		assert.ok(payload);
		world.dependencies.behavior = {
			onDispatch: async () => ({
				decision: "accept",
				payload:
					refused === "another task type"
						? l.asUnknown$TypedObject({
								$type: "com.example.delivery#offer",
								parcel: "small",
							})
						: payload,
			}),
		};
		await world.router.start();
		// The offer's vehicle seats 4, so five passengers cannot ride
		const fivePassengers = {
			...world.dispatch.payload,
			passengers: 5,
		} as typeof world.dispatch.payload;
		await world.publish({
			...world.dispatch,
			payload:
				refused === "too few seats" ? fivePassengers : world.dispatch.payload,
		});
		await eventually(() => assert.equal(world.errors.length, 1));
		assert.match(
			String(world.errors[0]),
			refused === "too few seats" ? /4 seats for 5 passengers/ : /ride/,
		);
		assert.equal(world.sent.length, 0);
		assert.deepEqual(world.network.hiddenWrites, []);
	});
}

test("drops dispatches whose writer is not the configured coordinator", async (t) => {
	const world = await harness();
	t.after(() => world.router.stop());
	// Deliberately permit a rogue feed write to check the SDK's own author filter
	world.network.registerService(coordinatorServiceId(COORDINATOR), {
		checkUserAccess: async () => true,
	});
	await world.router.start();
	await world.taxi.putSpaceRecord(
		world.feed,
		hivemind.coordinator.dispatch.$nsid,
		world.dispatch.taskId,
		l.asUnknown$TypedObject(world.dispatch),
	);
	await world.router.settled();
	assert.equal(world.decisions(), 0);
	assert.equal(world.sent.length, 0);
});

test("withdraws a decision that is still pending before any offer is written", async (t) => {
	let finish: (answer: OfferAnswer) => void = () => {};
	let deciding = false;
	const decision = new Promise<OfferAnswer>((resolve) => {
		finish = resolve;
	});
	const world = await harness({
		behavior: {
			onDispatch: () => {
				deciding = true;
				return decision;
			},
		},
	});
	t.after(async () => {
		finish({ decision: "decline" });
		await world.router.stop();
	});
	await world.router.start();
	await world.publish();
	await eventually(() => assert.ok(deciding));
	await world.router.withdraw(world.dispatch.taskId);
	finish({ decision: "decline" });
	await world.router.settled();
	assert.equal(world.sent.length, 0);
});

test("withdraw waits for an in-flight write and removes the record it created", async (t) => {
	const world = await harness();
	let release: () => void = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	let writing = false;
	world.dependencies.gateway = {
		watchSpace: world.taxi.watchSpace.bind(world.taxi),
		deleteSpaceRecord: world.taxi.deleteSpaceRecord.bind(world.taxi),
		putSpaceRecord: async (...args) => {
			writing = true;
			await hold;
			await world.taxi.putSpaceRecord(...args);
		},
	};
	t.after(async () => {
		release();
		await world.router.stop();
	});
	await world.router.start();
	await world.publish();
	await eventually(() => assert.ok(writing));
	const withdrawing = world.router.withdraw(world.dispatch.taskId);
	release();
	await withdrawing;
	await world.router.settled();
	const remaining: unknown[] = [];
	const stop = await world.spaces.watchOfferIntake((change) => {
		remaining.push(change);
	});
	t.after(stop);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(remaining, []);
	assert.equal(world.sent.length, 0);
});

test("an operator cannot mutate the dispatch task ID or deadline used by the router", async (t) => {
	const world = await harness({
		behavior: {
			onDispatch: async (dispatch) => {
				dispatch.taskId = "anotheraaaaaaaaaaaaaaaaaaa";
				dispatch.respondBy = l.toDatetimeString(START);
				return { decision: "decline" };
			},
		},
	});
	t.after(() => world.router.stop());
	await world.router.start();
	await world.publish();
	await world.router.settled();
	assert.equal(world.sent.length, 1);
	assert.equal(world.sent[0].taskId, world.dispatch.taskId);
});

test("withdraw retries a temporary Gateway deletion failure", async (t) => {
	const world = await harness();
	t.after(() => world.router.stop());
	let attempts = 0;
	world.dependencies.gateway = {
		watchSpace: world.taxi.watchSpace.bind(world.taxi),
		putSpaceRecord: world.taxi.putSpaceRecord.bind(world.taxi),
		deleteSpaceRecord: async (...args) => {
			if (++attempts === 1) {
				throw new Error("temporary delete failure");
			}
			await world.taxi.deleteSpaceRecord(...args);
		},
	};
	await world.router.start();
	await world.publish();
	await world.router.settled();
	await world.router.withdraw(world.dispatch.taskId);
	assert.equal(attempts, 2);
	await world.publish();
	await world.router.settled();
	assert.equal(world.sent.length, 1);
});

test("a partial subscription failure releases every previously opened feed watch", async (t) => {
	const world = await harness();
	t.after(() => world.router.stop());
	let stopped = 0;
	world.dependencies.feeds = [
		DOWNTOWN_FEED,
		"at://did:plc:missing/com.hivemind-network.feed.declaration/missing",
	];
	world.dependencies.gateway = {
		putSpaceRecord: world.taxi.putSpaceRecord.bind(world.taxi),
		deleteSpaceRecord: world.taxi.deleteSpaceRecord.bind(world.taxi),
		watchSpace: async (...args) => {
			const stop = await world.taxi.watchSpace(...args);
			return () => {
				stopped++;
				stop();
			};
		},
	};
	await assert.rejects(world.router.start(), SpaceAccessDeniedError);
	assert.equal(stopped, 1);
	await world.publish();
	await world.router.settled();
	assert.equal(world.decisions(), 0);
});

test("concurrent starts and repeated feeds produce one subscription and one decision", async (t) => {
	const world = await harness();
	t.after(() => world.router.stop());
	world.dependencies.feeds = [DOWNTOWN_FEED, DOWNTOWN_FEED];
	let watches = 0;
	world.dependencies.gateway = {
		putSpaceRecord: world.taxi.putSpaceRecord.bind(world.taxi),
		deleteSpaceRecord: world.taxi.deleteSpaceRecord.bind(world.taxi),
		watchSpace: async (...args) => {
			watches++;
			return world.taxi.watchSpace(...args);
		},
	};
	await Promise.all([world.router.start(), world.router.start()]);
	await Promise.all([world.publish(), world.publish()]);
	await world.router.settled();
	assert.equal(watches, 1);
	assert.equal(world.decisions(), 1);
	assert.equal(world.sent.length, 1);
});

test("a concurrent restart waits for the previous stop to finish", async (t) => {
	let finish: (answer: OfferAnswer) => void = () => {};
	let deciding = false;
	const decision = new Promise<OfferAnswer>((resolve) => {
		finish = resolve;
	});
	const world = await harness({
		behavior: {
			onDispatch: () => {
				deciding = true;
				return decision;
			},
		},
	});
	t.after(async () => {
		finish({ decision: "decline" });
		await world.router.stop();
	});
	await world.router.start();
	await world.publish();
	await eventually(() => assert.ok(deciding));
	const stopping = world.router.stop();
	let restarted = false;
	const starting = world.router.start().then(() => {
		restarted = true;
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(restarted, false);
	finish({ decision: "decline" });
	await Promise.all([stopping, starting]);
	await world.router.settled();
	assert.equal(restarted, true);
	assert.equal(world.sent.length, 1);
});

test("the same task arriving through two different feed spaces produces one offer", async (t) => {
	const world = await harness();
	t.after(() => world.router.stop());
	await world.stores.publicIndex.apply(
		created(FEED_OWNER, "private", feedDeclaration()),
	);
	await world.stores.publicIndex.apply(
		created(TAXI_ONE, "self", agentProfile([DOWNTOWN_FEED, PRIVATE_FEED])),
	);
	await world.spaces.setUpFeedSpace(PRIVATE_FEED);
	world.dependencies.feeds = [DOWNTOWN_FEED, PRIVATE_FEED];
	await world.router.start();
	await Promise.all([
		world.publish(),
		world.coordinator.putSpaceRecord(
			await feedSpaceRef(COORDINATOR, PRIVATE_FEED),
			hivemind.coordinator.dispatch.$nsid,
			world.dispatch.taskId,
			l.asUnknown$TypedObject(world.dispatch),
		),
	]);
	await world.router.settled();
	assert.equal(world.decisions(), 1);
	assert.equal(world.sent.length, 1);
	assert.deepEqual(world.errors, []);
});

test("forgets a task once the dispatches of all its feeds are deleted", async (t) => {
	const world = await harness();
	t.after(() => world.router.stop());
	await world.stores.publicIndex.apply(
		created(FEED_OWNER, "private", feedDeclaration()),
	);
	await world.stores.publicIndex.apply(
		created(TAXI_ONE, "self", agentProfile([DOWNTOWN_FEED, PRIVATE_FEED])),
	);
	await world.spaces.setUpFeedSpace(PRIVATE_FEED);
	const privateFeed = await feedSpaceRef(COORDINATOR, PRIVATE_FEED);
	world.dependencies.feeds = [DOWNTOWN_FEED, PRIVATE_FEED];
	await world.router.start();
	await world.publish();
	await world.coordinator.putSpaceRecord(
		privateFeed,
		hivemind.coordinator.dispatch.$nsid,
		world.dispatch.taskId,
		l.asUnknown$TypedObject(world.dispatch),
	);
	await eventually(() => assert.equal(world.sent.length, 1));
	assert.equal(world.router.trackedTasks, 1);

	// One feed's dispatch is gone; the task is still open in the other
	await world.coordinator.deleteSpaceRecord(
		world.feed,
		hivemind.coordinator.dispatch.$nsid,
		world.dispatch.taskId,
	);
	await new Promise<void>((resolve) => setImmediate(resolve));
	await world.router.settled();
	assert.equal(world.router.trackedTasks, 1);

	await world.coordinator.deleteSpaceRecord(
		privateFeed,
		hivemind.coordinator.dispatch.$nsid,
		world.dispatch.taskId,
	);
	await eventually(() => assert.equal(world.router.trackedTasks, 0));
	assert.equal(world.decisions(), 1);
	assert.deepEqual(world.errors, []);
});

test("forgets a task whose dispatch closes while the operator decides", async (t) => {
	let finish: (answer: OfferAnswer) => void = () => {};
	let started = false;
	const decision = new Promise<OfferAnswer>((resolve) => {
		finish = resolve;
	});
	const world = await harness({
		behavior: {
			onDispatch: () => {
				started = true;
				return decision;
			},
		},
	});
	t.after(async () => {
		finish({ decision: "decline" });
		await world.router.stop();
	});
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(started, true));
	await world.coordinator.deleteSpaceRecord(
		world.feed,
		hivemind.coordinator.dispatch.$nsid,
		world.dispatch.taskId,
	);
	await new Promise<void>((resolve) => setImmediate(resolve));
	// The decision is still running, so the task stays until it ends
	assert.equal(world.router.trackedTasks, 1);
	finish({ decision: "decline" });
	await world.router.settled();
	assert.equal(world.router.trackedTasks, 0);
	assert.equal(world.sent.length, 0);
});

// HivemindAgent (AgentClient) on the same world: the taxi is already enrolled there
function agentClient(
	world: Awaited<ReturnType<typeof createOfferRoutingWorld>>,
	feeds: AtUri[],
	errors: unknown[],
): HivemindAgent {
	return new HivemindAgent({
		gateway: world.taxi,
		coordinator: COORDINATOR,
		profile: {
			displayName: "Taxi one",
			operator: OPERATOR,
			taskTypes: ["com.hivemind-network.mobility.ride"],
			feeds,
		},
		trustedCoordinators: [COORDINATOR],
		behavior: {
			onDispatch: async (dispatch) => {
				const { payload } = rideOffer(dispatch.taskId, 180);
				assert.ok(payload);
				return { decision: "accept", payload };
			},
			onAssignment: async () => {},
		},
		onError: (error) => errors.push(error),
		now: () => world.clock.now(),
	});
}

const TAXI_ONE_PROFILE =
	`at://${TAXI_ONE}/com.hivemind-network.agent.profile/self` as AtUri;

test("HivemindAgent publishes its profile, then answers the dispatches of its feeds", async (t) => {
	const world = await createOfferRoutingWorld();
	const errors: unknown[] = [];
	const offers: RecordChange[] = [];
	const unwatch = await world.spaces.watchOfferIntake((change) => {
		offers.push(change);
	});
	const agent = agentClient(world, [DOWNTOWN_FEED], errors);
	t.after(async () => {
		unwatch();
		await agent.stop();
	});

	await agent.start();
	const profile = hivemind.agent.profile.main.parse(
		await world.taxi.getRecord(TAXI_ONE_PROFILE),
	);
	assert.equal(profile.displayName, "Taxi one");

	await world.publish();
	await eventually(() => assert.equal(offers.length, 1));
	assert.equal(offers[0].author, TAXI_ONE);
	assert.deepEqual(errors, []);
});

test("HivemindAgent.start rejects for a feed it cannot follow, after publishing the profile", async () => {
	const world = await createOfferRoutingWorld();
	const errors: unknown[] = [];
	// The private feed has no space in this world, as before the coordinator set it up
	const agent = agentClient(world, [PRIVATE_FEED], errors);

	await assert.rejects(agent.start(), SpaceAccessDeniedError);
	assert.ok(await world.taxi.getRecord(TAXI_ONE_PROFILE));
	await agent.stop();
});

test("a dispatch that names the winner closes the task for the router, and tells onClosed who won", async (t) => {
	const closed: Array<[TaskId, string | undefined, string | undefined]> = [];
	const world = await harness({
		onClosed: (taskId, answer, winner) => {
			closed.push([taskId, answer, winner]);
		},
	});
	t.after(() => world.router.stop());
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(world.sent.length, 1));

	// Closed by naming the winner (ADR-018), then deleted once the task ended: one onClosed
	await world.coordinator.putSpaceRecord(
		world.feed,
		hivemind.coordinator.dispatch.$nsid,
		world.dispatch.taskId,
		l.asUnknown$TypedObject({
			...world.dispatch,
			assignedAgent: "did:plc:winner",
		}),
	);
	await eventually(() => assert.equal(closed.length, 1));
	await world.coordinator.deleteSpaceRecord(
		world.feed,
		hivemind.coordinator.dispatch.$nsid,
		world.dispatch.taskId,
	);
	await world.router.settled();
	assert.deepEqual(closed, [
		[world.dispatch.taskId, "accept", "did:plc:winner"],
	]);
	// A dispatch already closed this way is never answered, even by an agent that sees it first
	const late = taskIdFor("late");
	await world.coordinator.putSpaceRecord(
		world.feed,
		hivemind.coordinator.dispatch.$nsid,
		late,
		l.asUnknown$TypedObject({
			...world.dispatch,
			taskId: late,
			assignedAgent: "did:plc:winner",
		}),
	);
	await world.router.settled();
	assert.equal(world.sent.length, 1);
	assert.equal(closed.length, 1);
});

test("tells onClosed once per forgotten task, and what the agent answered", async (t) => {
	const closed: Array<[TaskId, string | undefined]> = [];
	const world = await harness({
		onClosed: (taskId, answer) => {
			closed.push([taskId, answer]);
		},
	});
	t.after(() => world.router.stop());
	await world.router.start();
	await world.publish();
	await eventually(() => assert.equal(world.sent.length, 1));
	// A second task whose dispatch is already past respondBy gets no answer
	const unanswered = taskIdFor("unanswered");
	await world.coordinator.putSpaceRecord(
		world.feed,
		hivemind.coordinator.dispatch.$nsid,
		unanswered,
		l.asUnknown$TypedObject({
			...world.dispatch,
			taskId: unanswered,
			respondBy: l.toDatetimeString(START),
		}),
	);
	await world.router.settled();
	for (const taskId of [world.dispatch.taskId, unanswered]) {
		await world.coordinator.deleteSpaceRecord(
			world.feed,
			hivemind.coordinator.dispatch.$nsid,
			taskId,
		);
	}
	await eventually(() => assert.equal(closed.length, 2));
	await world.router.settled();
	assert.deepEqual(closed, [
		[world.dispatch.taskId, "accept"],
		[unanswered, undefined],
	]);
});

// The offer intake as the coordinator reads it, and the decision of each record
async function followOfferIntake(
	t: TestContext,
	world: Awaited<ReturnType<typeof harness>>,
) {
	const changes: RecordChange[] = [];
	const stop = await world.spaces.watchOfferIntake((change) => {
		changes.push(change);
	});
	t.after(stop);
	const decisionsFor = (taskId: TaskId) =>
		changes
			.map((change) => hivemind.agent.offer.main.parse(change.record))
			.filter((offer) => offer.taskId === taskId)
			.map(({ decision, declineReason }) =>
				declineReason ? `${decision} (${declineReason})` : decision,
			);
	return { changes, decisionsFor };
}

test("declineOthers answers the agent's other accepted tasks again with a decline under the same key", async (t) => {
	const closed: Array<[TaskId, string | undefined]> = [];
	const world = await harness({
		onClosed: (taskId, answer) => {
			closed.push([taskId, answer]);
		},
	});
	t.after(() => world.router.stop());
	const intake = await followOfferIntake(t, world);
	const won = world.dispatch.taskId;
	const other = taskIdFor("other");
	await world.router.start();
	await world.publish();
	await world.publish({ ...world.dispatch, taskId: other });
	await eventually(() => assert.equal(world.sent.length, 2));

	await world.router.declineOthers(won);
	await eventually(() => assert.equal(intake.changes.length, 3));
	assert.deepEqual(intake.decisionsFor(won), ["accept"]);
	assert.deepEqual(intake.decisionsFor(other), ["accept", "decline (busy)"]);
	const [, otherCreate, otherUpdate] = intake.changes;
	assert.equal(otherUpdate.action, "update");
	assert.equal(otherUpdate.rkey, otherCreate.rkey);

	// Closing both: the won task may hold an accept, the other one holds a decline
	for (const taskId of [won, other]) {
		await world.coordinator.deleteSpaceRecord(
			world.feed,
			hivemind.coordinator.dispatch.$nsid,
			taskId,
		);
	}
	await eventually(() => assert.equal(closed.length, 2));
	assert.deepEqual(closed, [
		[won, "accept"],
		[other, "decline"],
	]);
	assert.deepEqual(world.errors, []);
});

test("a decision still running when the agent wins another task ends in a decline", async (t) => {
	const other = taskIdFor("other");
	let release = () => {};
	const deciding = new Promise<void>((resolve) => {
		release = resolve;
	});
	const world = await harness({
		behavior: {
			onDispatch: async (dispatch) => {
				if (dispatch.taskId === other) {
					await deciding;
				}
				const { payload } = rideOffer(dispatch.taskId, 180);
				assert.ok(payload);
				return { decision: "accept", payload };
			},
		},
	});
	t.after(async () => {
		release();
		await world.router.stop();
	});
	const intake = await followOfferIntake(t, world);
	await world.router.start();
	await world.publish();
	await world.publish({ ...world.dispatch, taskId: other });
	await eventually(() => assert.equal(world.sent.length, 1));

	await world.router.declineOthers(world.dispatch.taskId);
	release();
	await world.router.settled();
	await eventually(() => assert.equal(intake.changes.length, 2));
	// The operator's accept never reaches the intake
	assert.deepEqual(intake.decisionsFor(other), ["decline (busy)"]);
	assert.deepEqual(world.errors, []);
});

test("an accept still being written when the agent wins another task is replaced by a decline", async (t) => {
	const world = await harness();
	const other = taskIdFor("other");
	// Hold the first write for the other task until the agent has won
	let releaseWrite = () => {};
	const writeHeld = new Promise<void>((resolve) => {
		releaseWrite = resolve;
	});
	let holding = false;
	const put = world.taxi.putSpaceRecord.bind(world.taxi);
	world.taxi.putSpaceRecord = async (space, collection, rkey, record) => {
		const offer = hivemind.agent.offer.main.safeParse(record);
		if (offer.success && offer.value.taskId === other && !holding) {
			holding = true;
			await writeHeld;
		}
		return put(space, collection, rkey, record);
	};
	t.after(async () => {
		releaseWrite();
		await world.router.stop();
	});
	const intake = await followOfferIntake(t, world);
	await world.router.start();
	await world.publish();
	await world.publish({ ...world.dispatch, taskId: other });
	await eventually(() => assert.ok(holding));

	await world.router.declineOthers(world.dispatch.taskId);
	releaseWrite();
	await world.router.settled();
	await eventually(() =>
		assert.deepEqual(intake.decisionsFor(other), ["accept", "decline (busy)"]),
	);
	assert.deepEqual(world.errors, []);
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Assignments (K5)
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The coordinator's #hivemind_attestation key and a DID document that publishes it
async function attestingCoordinator() {
	const keypair = await P256Keypair.create({ exportable: true });
	const signer = await P256AttestationSigner.fromPrivateKeyHex(
		Buffer.from(await keypair.export()).toString("hex"),
		`${COORDINATOR}#hivemind_attestation`,
	);
	const document: DidDocument = {
		id: COORDINATOR,
		verificationMethod: [
			{
				id: `${COORDINATOR}#hivemind_attestation`,
				type: "Multikey",
				controller: COORDINATOR,
				publicKeyMultibase: signer.publicDidKey().slice("did:key:".length),
			},
		],
	};
	return { signer, document };
}

// An assignment as the coordinator signs it, for this agent unless told otherwise
async function signedAssignment(
	signer: P256AttestationSigner,
	taskId: TaskId,
	agent = TAXI_ONE,
): Promise<Assignment> {
	const unsigned: UnsignedAssignment = {
		$type: "com.hivemind-network.coordinator.assignment",
		taskId,
		agent,
		requester: RIDER,
		request: rideRequest(taskId).payload,
		terms: rideOffer(taskId, 180).payload as TypedObject,
		issuedAt: l.toDatetimeString(START),
	};
	return { ...unsigned, attestation: await signer.sign(unsigned) };
}

// The runner on the taxi's LocalSimGateway, with the actual task spaces of AtprotoSpaces. The
// behavior reports accepted and completed; retry waits only yield, and onSleep can act in them
async function assignmentHarness(
	overrides: Partial<AgentAssignmentRunnerDependencies> = {},
) {
	const world = await createOfferRoutingWorld();
	const keys = await attestingCoordinator();
	const taskId = world.dispatch.taskId;
	const errors: Array<{ error: unknown; taskId: TaskId }> = [];
	const assignments: Assignment[] = [];
	const lost: TaskId[] = [];
	// The tasks the runner won and declined the agent's other open tasks for
	const declinedFor: TaskId[] = [];
	const hooks: {
		onSleep?: () => Promise<void>;
		onDecline?: () => Promise<void>;
	} = {};
	const delays: number[] = [];
	const dependencies: AgentAssignmentRunnerDependencies = {
		gateway: world.taxi,
		coordinator: COORDINATOR,
		trustedCoordinators: [COORDINATOR],
		verifier: new DidAttestationVerifier({
			resolveDidDocument: async (did) =>
				did === COORDINATOR ? keys.document : null,
		}),
		behavior: {
			onAssignment: async (assignment, report) => {
				assignments.push(assignment);
				await report({ status: "accepted" });
				await report({ status: "completed" });
			},
			onLost: (lostTask) => {
				lost.push(lostTask);
			},
		},
		declineOthers: async (won) => {
			declinedFor.push(won);
			await hooks.onDecline?.();
		},
		onError: (error, failedTask) => {
			errors.push({ error, taskId: failedTask });
		},
		now: () => world.clock.now(),
		sleep: async (delayMs) => {
			delays.push(delayMs);
			await new Promise<void>((resolve) => setImmediate(resolve));
			await hooks.onSleep?.();
		},
		...overrides,
	};
	const runner = new AgentAssignmentRunner(dependencies);
	await world.spaces.createTaskSpace(taskId, RIDER);
	// The progress records the coordinator reads in the task space
	const statuses: string[] = [];
	const stopReading = await world.spaces.watchTaskSpace(taskId, (change) => {
		if (change.collection === hivemind.agent.progress.$nsid && change.record) {
			statuses.push(hivemind.agent.progress.main.parse(change.record).status);
		}
	});
	return {
		...world,
		keys,
		taskId,
		space: taskSpaceRef(COORDINATOR, taskId),
		dependencies,
		runner,
		errors,
		assignments,
		lost,
		declinedFor,
		hooks,
		statuses,
		stopReading,
		delays,
		// The coordinator ends the task, as when the requester cancels it
		endTask: async (phase = "cancelled") => {
			await world.spaces.writeTaskState(taskId, {
				$type: "com.hivemind-network.coordinator.taskState",
				phase,
				updatedAt: l.toDatetimeString(START),
			});
			// LocalSimGateway delivers in a microtask
			await new Promise<void>((resolve) => setImmediate(resolve));
		},
		// The coordinator's side: add the winner to the task space, then write the assignment
		assign: async (assignment?: Assignment) =>
			world.spaces.assign(
				taskId,
				assignment ?? (await signedAssignment(keys.signer, taskId)),
			),
		// Write an assignment record without adding anyone to the task space
		writeAssignment: (assignment: Assignment, gateway = world.coordinator) =>
			gateway.putSpaceRecord(
				taskSpaceRef(COORDINATOR, assignment.taskId),
				hivemind.coordinator.assignment.$nsid,
				"self",
				l.asUnknown$TypedObject(assignment),
			),
	};
}

test("acts on a verified assignment once its task space opens, and its progress reaches the coordinator", async (t) => {
	const world = await assignmentHarness();
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	await world.assign();
	world.runner.closed(world.taskId, "accept");
	await eventually(() =>
		assert.deepEqual(world.statuses, ["accepted", "completed"]),
	);
	await world.runner.settled();
	assert.equal(world.assignments.length, 1);
	assert.equal(world.assignments[0].taskId, world.taskId);
	assert.equal(world.assignments[0].agent, TAXI_ONE);
	assert.deepEqual(world.lost, []);
	assert.deepEqual(world.errors, []);
	assert.deepEqual(world.network.hiddenWrites, []);
});

test("tries a task space it could not reach again, with waits doubling, and takes it once it opens", async (t) => {
	let failures = 2;
	const world = await assignmentHarness();
	const gateway = world.taxi;
	world.dependencies.gateway = {
		did: gateway.did,
		putSpaceRecord: gateway.putSpaceRecord.bind(gateway),
		watchSpace: async (space, onChange) => {
			if (failures > 0) {
				failures--;
				throw new Error("fetch failed");
			}
			return gateway.watchSpace(space, onChange);
		},
	};
	const runner = new AgentAssignmentRunner(world.dependencies);
	t.after(async () => {
		world.stopReading();
		await runner.stop();
	});
	await world.assign();
	runner.closed(world.taskId, "accept");
	await eventually(() =>
		assert.deepEqual(world.statuses, ["accepted", "completed"]),
	);
	assert.deepEqual(world.delays, [1_000, 2_000]);
	assert.deepEqual(world.lost, []);
	assert.deepEqual(world.errors, []);
});

test("waits for the assignment record when access comes first", async (t) => {
	const world = await assignmentHarness();
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	await world.authority.putMember(world.space, TAXI_ONE, {
		read: true,
		write: true,
	});
	world.runner.closed(world.taskId, "accept");
	await world.runner.settled();
	assert.deepEqual(world.assignments, []);
	await world.writeAssignment(
		await signedAssignment(world.keys.signer, world.taskId),
	);
	await eventually(() =>
		assert.deepEqual(world.statuses, ["accepted", "completed"]),
	);
	assert.deepEqual(world.errors, []);
});

test("reports a task lost at once when its task space is refused: the dispatches close only after the winner joined", async (t) => {
	const world = await assignmentHarness();
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	world.runner.closed(world.taskId, "accept");
	await eventually(() => assert.deepEqual(world.lost, [world.taskId]));
	await world.runner.settled();
	assert.deepEqual(world.delays, []);
	assert.deepEqual(world.assignments, []);
	assert.deepEqual(world.errors, []);
});

test("reports a task space it cannot reach through the access window, and does not count the task lost", async (t) => {
	const world = await assignmentHarness();
	const gateway = world.taxi;
	world.dependencies.gateway = {
		did: gateway.did,
		putSpaceRecord: gateway.putSpaceRecord.bind(gateway),
		watchSpace: async () => {
			throw new Error("fetch failed");
		},
	};
	const runner = new AgentAssignmentRunner(world.dependencies);
	t.after(async () => {
		world.stopReading();
		await runner.stop();
	});
	runner.closed(world.taskId, "accept");
	await eventually(() => assert.equal(world.errors.length, 1));
	await runner.settled();
	// Waits doubling from 1 s up to 8 s, until two minutes of waiting are used up
	assert.deepEqual(world.delays, [
		1_000,
		2_000,
		4_000,
		...Array<number>(14).fill(8_000),
	]);
	assert.match(String(world.errors[0].error), /fetch failed/);
	assert.deepEqual(world.lost, []);
});

test("stops writing progress once the coordinator ends the task, and takes the next one", async (t) => {
	let cancel = () => {};
	const cancelled = new Promise<void>((resolve) => {
		cancel = resolve;
	});
	const started: TaskId[] = [];
	const refused: unknown[] = [];
	const world = await assignmentHarness({
		behavior: {
			onAssignment: async (assignment, report) => {
				started.push(assignment.taskId);
				await report({ status: "accepted" });
				if (started.length === 1) {
					await cancelled;
					// Like TaxiBehavior, the ride ends at its next report
					await report({ status: "enRoute" }).catch((error: unknown) => {
						refused.push(error);
					});
				}
			},
		},
	});
	t.after(async () => {
		cancel();
		world.stopReading();
		await world.runner.stop();
	});
	// The assignment arrives while the runner already follows the task space, as from the
	// coordinator, which adds the winner before it writes the assignment
	await world.authority.putMember(world.space, TAXI_ONE, {
		read: true,
		write: true,
	});
	world.runner.closed(world.taskId, "accept");
	await world.runner.settled();
	await world.writeAssignment(
		await signedAssignment(world.keys.signer, world.taskId),
	);
	await eventually(() => assert.deepEqual(world.statuses, ["accepted"]));
	await world.endTask("cancelled");
	cancel();
	await world.runner.settled();
	assert.equal(refused.length, 1);
	assert.match(
		String(refused[0]),
		/has ended; its task space takes no more writes/,
	);
	assert.deepEqual(world.statuses, ["accepted"]);

	// The coordinator freed the agent, and so did the runner
	const next = taskIdFor("next");
	await world.spaces.createTaskSpace(next, RIDER);
	await world.spaces.assign(
		next,
		await signedAssignment(world.keys.signer, next),
	);
	world.runner.closed(next, "accept");
	await eventually(() => assert.deepEqual(started, [world.taskId, next]));
	await world.runner.settled();
	assert.deepEqual(world.errors, []);
});

test("does not start an assignment whose task has already ended", async (t) => {
	const world = await assignmentHarness();
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	await world.assign();
	await world.endTask("cancelled");
	world.runner.closed(world.taskId, "accept");
	await eventually(() => assert.equal(world.errors.length, 1));
	await world.runner.settled();
	assert.match(String(world.errors[0].error), /the task has already ended/);
	// The agent did not win anything it can carry out, so its other tasks stay as answered
	assert.deepEqual(world.declinedFor, []);
	assert.deepEqual(world.assignments, []);
	assert.deepEqual(world.statuses, []);
});

test("does not start an assignment whose task ends while the other tasks are declined", async (t) => {
	const world = await assignmentHarness();
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	// The requester cancels while the agent declines its other open tasks
	world.hooks.onDecline = () => world.endTask("cancelled");
	await world.assign();
	world.runner.closed(world.taskId, "accept");
	await eventually(() => assert.equal(world.errors.length, 1));
	await world.runner.settled();
	assert.match(String(world.errors[0].error), /the task has already ended/);
	assert.deepEqual(world.declinedFor, [world.taskId]);
	assert.deepEqual(world.assignments, []);
	assert.deepEqual(world.statuses, []);
});

test("starts no assignment once it is stopping, even if the verification succeeds after", async (t) => {
	let release = () => {};
	const verified = new Promise<void>((resolve) => {
		release = resolve;
	});
	let verifying = false;
	const world = await assignmentHarness({
		verifier: {
			verify: async () => {
				verifying = true;
				await verified;
				return true;
			},
		},
	});
	t.after(async () => {
		release();
		world.stopReading();
		await world.runner.stop();
	});
	await world.assign();
	world.runner.closed(world.taskId, "accept");
	await eventually(() => assert.equal(verifying, true));
	const stopping = world.runner.stop();
	release();
	await stopping;
	// Nothing was started: no task declined, no behavior called, no progress written
	assert.deepEqual(world.declinedFor, []);
	assert.deepEqual(world.assignments, []);
	assert.deepEqual(world.statuses, []);
	assert.deepEqual(world.errors, []);
});

test("starts no assignment when it is stopped while the other tasks are declined", async (t) => {
	const world = await assignmentHarness();
	let stopping: Promise<void> | undefined;
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	world.hooks.onDecline = async () => {
		stopping = world.runner.stop();
	};
	await world.assign();
	world.runner.closed(world.taskId, "accept");
	await eventually(() => assert.deepEqual(world.declinedFor, [world.taskId]));
	await eventually(() => assert.ok(stopping));
	await stopping;
	assert.deepEqual(world.assignments, []);
	assert.deepEqual(world.statuses, []);
	assert.deepEqual(world.errors, []);
});

test("writes nothing for a progress retry still waiting when the assignment is over", async (t) => {
	let wake = () => {};
	const woken = new Promise<void>((resolve) => {
		wake = resolve;
	});
	let waiting = false;
	let failures = 1;
	let pending: Promise<void> | undefined;
	const world = await assignmentHarness({
		behavior: {
			// Returns while its first report waits to retry, as a behavior that does not await it
			onAssignment: async (_assignment, report) => {
				pending = report({ status: "accepted" });
			},
		},
	});
	const put = world.taxi.putSpaceRecord.bind(world.taxi);
	world.taxi.putSpaceRecord = async (space, collection, rkey, record) => {
		if (collection === hivemind.agent.progress.$nsid && failures-- > 0) {
			throw new Error("space host unreachable");
		}
		await put(space, collection, rkey, record);
	};
	world.hooks.onSleep = async () => {
		waiting = true;
		await woken;
	};
	t.after(async () => {
		wake();
		world.stopReading();
		await world.runner.stop();
	});
	await world.assign();
	world.runner.closed(world.taskId, "accept");
	await eventually(() => assert.equal(waiting, true));
	await world.runner.settled();
	wake();
	assert.ok(pending);
	await assert.rejects(pending, /no longer carried out/);
	assert.deepEqual(world.statuses, []);
});

test("keeps working when onError itself throws", async (t) => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	t.after(() => {
		process.off("unhandledRejection", onUnhandled);
	});
	let calls = 0;
	const world = await assignmentHarness({
		onError: () => {
			calls++;
			throw new Error("the operator's onError failed");
		},
	});
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	const signed = await signedAssignment(world.keys.signer, world.taskId);
	await world.assign({
		...signed,
		terms: rideOffer(world.taskId, 60).payload as TypedObject,
	});
	world.runner.closed(world.taskId, "accept");
	await eventually(() => assert.equal(calls, 1));
	await world.runner.settled();
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(unhandled, []);
});

test("refuses a retry delay longer than setTimeout can wait", async () => {
	const world = await assignmentHarness();
	world.stopReading();
	const config = {
		...DEFAULT_ASSIGNMENT_CONFIG,
		maxAttempts: 2,
		retryDelayMs: 1_000,
	};
	assert.throws(
		() =>
			new AgentAssignmentRunner(world.dependencies, {
				...config,
				maxRetryDelayMs: 2_147_483_648,
			}),
		/invalid retry configuration/,
	);
	assert.doesNotThrow(
		() =>
			new AgentAssignmentRunner(world.dependencies, {
				...config,
				maxRetryDelayMs: 2_147_483_647,
			}),
	);
});

test("a declined task counts as lost when it closes, without a look at its task space", async (t) => {
	const world = await assignmentHarness();
	const looked: string[] = [];
	const watch = world.taxi.watchSpace.bind(world.taxi);
	world.taxi.watchSpace = async (space, onChange) => {
		looked.push(space);
		return watch(space, onChange);
	};
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	world.runner.closed(world.taskId, "decline");
	await world.runner.settled();
	assert.deepEqual(world.lost, [world.taskId]);
	assert.deepEqual(looked, []);
	assert.deepEqual(world.errors, []);
});

// ADR-018: a dispatch closed by naming another agent tells the others that they lost
test("an accepted task whose dispatch named another winner counts as lost, without a look at its task space", async (t) => {
	const world = await assignmentHarness();
	const looked: string[] = [];
	const watch = world.taxi.watchSpace.bind(world.taxi);
	world.taxi.watchSpace = async (space, onChange) => {
		looked.push(space);
		return watch(space, onChange);
	};
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	world.runner.closed(world.taskId, "accept", "did:plc:someoneelse");
	await world.runner.settled();
	assert.deepEqual(world.lost, [world.taskId]);
	assert.deepEqual(looked, []);
	assert.deepEqual(world.errors, []);
});

test("an accepted task whose dispatch named the agent itself is carried out", async (t) => {
	const world = await assignmentHarness();
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	await world.assign();
	world.runner.closed(world.taskId, "accept", world.taxi.did);
	await world.runner.settled();
	assert.equal(world.assignments.length, 1);
	assert.deepEqual(world.lost, []);
});

test("does not look at a task the agent did not answer", async (t) => {
	const world = await assignmentHarness();
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	await world.assign();
	world.runner.closed(world.taskId, undefined);
	await world.runner.settled();
	assert.deepEqual(world.assignments, []);
	assert.deepEqual(world.lost, []);
	assert.deepEqual(world.statuses, []);
});

test("refuses a tampered assignment and reports it", async (t) => {
	const world = await assignmentHarness();
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	const signed = await signedAssignment(world.keys.signer, world.taskId);
	await world.assign({
		...signed,
		terms: rideOffer(world.taskId, 60).payload as TypedObject,
	});
	world.runner.closed(world.taskId, "accept");
	await eventually(() => assert.equal(world.errors.length, 1));
	await world.runner.settled();
	assert.match(String(world.errors[0].error), /attestation does not verify/);
	assert.equal(world.errors[0].taskId, world.taskId);
	assert.deepEqual(world.assignments, []);
	assert.deepEqual(world.statuses, []);
});

test("refuses a validly signed assignment that names another agent", async (t) => {
	const world = await assignmentHarness();
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	await world.authority.putMember(world.space, TAXI_ONE, {
		read: true,
		write: true,
	});
	await world.writeAssignment(
		await signedAssignment(world.keys.signer, world.taskId, TAXI_TWO),
	);
	world.runner.closed(world.taskId, "accept");
	await eventually(() => assert.equal(world.errors.length, 1));
	await world.runner.settled();
	assert.match(String(world.errors[0].error), /names another agent or task/);
	assert.deepEqual(world.assignments, []);
});

test("drops an assignment record that the coordinator did not write", async (t) => {
	const world = await assignmentHarness();
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	await world.authority.putMember(world.space, TAXI_ONE, {
		read: true,
		write: true,
	});
	// The requester is a member too and copies a genuine signed assignment into its own repo
	const rider = new LocalSimGateway(world.network, RIDER);
	const signed = await signedAssignment(world.keys.signer, world.taskId);
	await world.writeAssignment(signed, rider);
	world.runner.closed(world.taskId, "accept");
	await world.runner.settled();
	assert.deepEqual(world.assignments, []);
	await world.writeAssignment(signed);
	await eventually(() => assert.equal(world.assignments.length, 1));
	await world.runner.settled();
	assert.deepEqual(world.errors, []);
	assert.deepEqual(world.network.hiddenWrites, []);
});

test("retries a verification refused while the DID document cannot be fetched", async (t) => {
	let lookups = 0;
	const keys = await attestingCoordinator();
	const world = await assignmentHarness({
		// One verify looks up twice (cached, then uncached); the first verify finds nothing
		verifier: new DidAttestationVerifier({
			resolveDidDocument: async () => (++lookups <= 2 ? null : keys.document),
		}),
	});
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	await world.assign(await signedAssignment(keys.signer, world.taskId));
	world.runner.closed(world.taskId, "accept");
	await eventually(() => assert.equal(world.assignments.length, 1));
	await world.runner.settled();
	assert.equal(lookups, 3);
	assert.deepEqual(world.errors, []);
});

test("acts on one assignment at a time", async (t) => {
	let finish = () => {};
	const running = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const started: TaskId[] = [];
	const world = await assignmentHarness({
		behavior: {
			onAssignment: async (assignment) => {
				started.push(assignment.taskId);
				await running;
			},
		},
	});
	t.after(async () => {
		finish();
		world.stopReading();
		await world.runner.stop();
	});
	const second = taskIdFor("second");
	await world.spaces.createTaskSpace(second, RIDER);
	await world.assign();
	await world.spaces.assign(
		second,
		await signedAssignment(world.keys.signer, second),
	);
	world.runner.closed(world.taskId, "accept");
	await eventually(() => assert.deepEqual(started, [world.taskId]));
	world.runner.closed(second, "accept");
	await eventually(() => assert.equal(world.errors.length, 1));
	assert.match(
		String(world.errors[0].error),
		new RegExp(`already carrying out ${world.taskId}`),
	);
	assert.equal(world.errors[0].taskId, second);
	finish();
	await world.runner.settled();
	assert.deepEqual(started, [world.taskId]);
});

test("declines the agent's other open tasks once it wins, and they count as lost when they close", async (t) => {
	const world = await assignmentHarness();
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	const other = taskIdFor("other");
	await world.assign();
	world.runner.closed(world.taskId, "accept");
	await eventually(() => assert.equal(world.assignments.length, 1));
	await world.runner.settled();
	assert.deepEqual(world.declinedFor, [world.taskId]);
	// The declined task's collection ends later; nobody looks at its task space
	world.runner.closed(other, "decline");
	assert.deepEqual(world.lost, [other]);
	assert.deepEqual(world.errors, []);
});

test("retries a failed progress write with the same record key", async (t) => {
	const keys: string[] = [];
	let failures = 1;
	const world = await assignmentHarness({
		createRkey: () => `3m5progress${keys.length}`,
	});
	const put = world.taxi.putSpaceRecord.bind(world.taxi);
	world.taxi.putSpaceRecord = async (space, collection, rkey, record) => {
		if (collection === hivemind.agent.progress.$nsid) {
			keys.push(rkey);
			if (failures-- > 0) {
				throw new Error("space host unreachable");
			}
		}
		await put(space, collection, rkey, record);
	};
	t.after(async () => {
		world.stopReading();
		await world.runner.stop();
	});
	await world.assign();
	world.runner.closed(world.taskId, "accept");
	await eventually(() =>
		assert.deepEqual(world.statuses, ["accepted", "completed"]),
	);
	// The first record is tried twice under its key, the second once under a new one
	assert.equal(keys.length, 3);
	assert.equal(keys[0], keys[1]);
	assert.notEqual(keys[1], keys[2]);
	assert.deepEqual(world.errors, []);
});

test("HivemindAgent carries a won ride through the coordinator until completed ends the task", async (t) => {
	const world = await createOfferRoutingWorld();
	const keys = await attestingCoordinator();
	const taskId = world.dispatch.taskId;
	const errors: unknown[] = [];
	// The coordinator's actual task spaces and offer intake; dispatches go to the feed space
	const spaces = new FakeSpaceService();
	spaces.watchOfferIntake = world.spaces.watchOfferIntake.bind(world.spaces);
	spaces.createTaskSpace = world.spaces.createTaskSpace.bind(world.spaces);
	spaces.assign = world.spaces.assign.bind(world.spaces);
	spaces.writeTaskState = world.spaces.writeTaskState.bind(world.spaces);
	spaces.watchTaskSpace = world.spaces.watchTaskSpace.bind(world.spaces);
	spaces.writeDispatch = async (_feed, dispatch) => {
		await world.publish(dispatch);
	};
	spaces.closeDispatch = (_feed, closedTask) =>
		world.coordinator.deleteSpaceRecord(
			world.feed,
			hivemind.coordinator.dispatch.$nsid,
			closedTask,
		);
	const coordinator = new TaskRunner(
		{
			stores: world.stores,
			spaces,
			router: fakeRouter,
			matching: fakeMatching,
			signer: keys.signer,
			billing: new BillingRuntime(world.stores, DEFAULT_BILLING_CONFIG),
			clock: world.clock,
			onError: (error) => {
				errors.push(error);
			},
		},
		NO_ROUNDS_TASKS_CONFIG,
	);
	const statuses: string[] = [];
	// The agent as an operator runs it: router and assignment runner wired by HivemindAgent
	const agent = new HivemindAgent(
		{
			gateway: world.taxi,
			coordinator: COORDINATOR,
			profile: {
				displayName: "Taxi one",
				operator: OPERATOR,
				taskTypes: ["com.hivemind-network.mobility.ride"],
				feeds: [DOWNTOWN_FEED],
			},
			behavior: {
				onDispatch: async (dispatch) => {
					const { payload } = rideOffer(dispatch.taskId, 180);
					assert.ok(payload);
					return { decision: "accept", payload };
				},
				onAssignment: async (_assignment, report) => {
					for (const status of ["accepted", "enRoute", "completed"] as const) {
						await report({ status });
						statuses.push(status);
					}
				},
			},
			trustedCoordinators: [COORDINATOR],
			onError: (error) => {
				errors.push(error);
			},
			now: () => world.clock.now(),
		},
		{
			verifier: new DidAttestationVerifier({
				resolveDidDocument: async () => keys.document,
			}),
			sleep: () => new Promise((resolve) => setImmediate(resolve)),
		},
	);
	t.after(async () => {
		await agent.stop();
		await coordinator.stop();
	});
	await coordinator.start();
	// A restart before the ride: the agent takes assignments again after stop() and start()
	await agent.start();
	await agent.stop();
	await agent.start();
	spaces.pushRequest(created(RIDER, "3m5abcde23456", rideRequest(taskId)));
	await coordinator.settled();
	await eventually(async () =>
		assert.equal((await world.stores.tasks.get(taskId))?.offers.length, 1),
	);
	// The second seeded taxi never answers, so collection ends at respondBy
	const respondBy = (await world.stores.tasks.get(taskId))?.state.respondBy;
	assert.ok(respondBy);
	world.clock.advanceBy(Date.parse(respondBy) - world.clock.now().getTime());
	await eventually(async () =>
		assert.equal(
			(await world.stores.tasks.get(taskId))?.state.phase,
			"completed",
		),
	);
	await agent.stop();
	assert.deepEqual(statuses, ["accepted", "enRoute", "completed"]);
	assert.deepEqual(errors, []);
	assert.deepEqual(world.network.hiddenWrites, []);
});

// HivemindAgent on the offer routing world, accepting every dispatch; the coordinator's side is
// played by hand: close a dispatch, add the winner to the task space and write the assignment
async function assigningAgent(
	t: TestContext,
	feeds: AtUri[] = [DOWNTOWN_FEED],
) {
	const world = await createOfferRoutingWorld();
	const keys = await attestingCoordinator();
	const errors: unknown[] = [];
	const started: TaskId[] = [];
	const agent = new HivemindAgent(
		{
			gateway: world.taxi,
			coordinator: COORDINATOR,
			profile: {
				displayName: "Taxi one",
				operator: OPERATOR,
				taskTypes: ["com.hivemind-network.mobility.ride"],
				feeds,
			},
			behavior: {
				onDispatch: async (dispatch) => {
					const { payload } = rideOffer(dispatch.taskId, 180);
					assert.ok(payload);
					return { decision: "accept", payload };
				},
				onAssignment: async (assignment, report) => {
					started.push(assignment.taskId);
					await report({ status: "accepted" });
				},
			},
			trustedCoordinators: [COORDINATOR],
			onError: (error) => {
				errors.push(error);
			},
			now: () => world.clock.now(),
		},
		{
			verifier: new DidAttestationVerifier({
				resolveDidDocument: async () => keys.document,
			}),
			sleep: () => new Promise((resolve) => setImmediate(resolve)),
		},
	);
	const offers: RecordChange[] = [];
	const unwatch = await world.spaces.watchOfferIntake((change) => {
		offers.push(change);
	});
	t.after(async () => {
		unwatch();
		await agent.stop();
	});
	const dispatchFor = (taskId: TaskId) =>
		world.coordinator.putSpaceRecord(
			world.feed,
			hivemind.coordinator.dispatch.$nsid,
			taskId,
			l.asUnknown$TypedObject({ ...world.dispatch, taskId }),
		);
	const closeDispatch = async (taskId: TaskId) => {
		await world.coordinator.deleteSpaceRecord(
			world.feed,
			hivemind.coordinator.dispatch.$nsid,
			taskId,
		);
		// LocalSimGateway delivers in a microtask
		await new Promise<void>((resolve) => setImmediate(resolve));
	};
	return {
		...world,
		keys,
		agent,
		errors,
		started,
		offers,
		dispatchFor,
		closeDispatch,
	};
}

test("HivemindAgent declines its other open task once it wins one, under the same record key", async (t) => {
	const world = await assigningAgent(t);
	const won = world.dispatch.taskId;
	const other = taskIdFor("other");
	await world.agent.start();
	await world.dispatchFor(won);
	await world.dispatchFor(other);
	await eventually(() => assert.equal(world.offers.length, 2));
	const otherOffer = world.offers.find(
		(change) => hivemind.agent.offer.main.parse(change.record).taskId === other,
	);
	assert.ok(otherOffer);

	// As the coordinator publishes it: the winner joins, then the dispatch closes (ADR-016)
	await world.spaces.createTaskSpace(won, RIDER);
	await world.spaces.assign(
		won,
		await signedAssignment(world.keys.signer, won),
	);
	await world.closeDispatch(won);
	await eventually(() => assert.deepEqual(world.started, [won]));
	// The offer for the other task is answered again: a decline, which still counts as an answer
	await eventually(() => {
		const update = world.offers.find(
			(change) => change.action === "update" && change.rkey === otherOffer.rkey,
		);
		assert.ok(update?.record);
		const record = hivemind.agent.offer.main.parse(update.record);
		assert.equal(record.decision, "decline");
		assert.equal(record.declineReason, "busy");
	});
	assert.ok(!world.offers.some((change) => change.action === "delete"));
	assert.deepEqual(world.errors, []);
});

test("HivemindAgent.stop also stops following the task spaces of closed tasks", async (t) => {
	const world = await assigningAgent(t);
	const taskId = world.dispatch.taskId;
	// Record every subscription that is released
	const released: string[] = [];
	const watch = world.taxi.watchSpace.bind(world.taxi);
	world.taxi.watchSpace = async (space, onChange) => {
		const stop = await watch(space, onChange);
		return () => {
			released.push(space);
			stop();
		};
	};
	await world.agent.start();
	await world.dispatchFor(taskId);
	await eventually(() => assert.equal(world.offers.length, 1));
	await world.spaces.createTaskSpace(taskId, RIDER);
	await world.authority.putMember(taskSpaceRef(COORDINATOR, taskId), TAXI_ONE, {
		read: true,
		write: true,
	});
	// Collection ends and the agent follows the task space, then the agent is stopped
	await world.closeDispatch(taskId);
	await world.agent.stop();
	assert.ok(released.includes(taskSpaceRef(COORDINATOR, taskId)));
	await world.spaces.assign(
		taskId,
		await signedAssignment(world.keys.signer, taskId),
	);
	// Time enough to verify and start the assignment, if anything still followed the task space
	await new Promise<void>((resolve) => setTimeout(resolve, 50));
	assert.deepEqual(world.started, []);
	assert.deepEqual(world.errors, []);
});

test("HivemindAgent.start releases a task space it opened when a later feed cannot be followed", async (t) => {
	const world = await assigningAgent(t, [DOWNTOWN_FEED, PRIVATE_FEED]);
	const taskId = world.dispatch.taskId;
	// The private feed has no space in this world; hold its refusal until the downtown task closed
	const privateFeed = await feedSpaceRef(COORDINATOR, PRIVATE_FEED);
	let releaseFeed = () => {};
	const feedHeld = new Promise<void>((resolve) => {
		releaseFeed = resolve;
	});
	const watch = world.taxi.watchSpace.bind(world.taxi);
	world.taxi.watchSpace = async (space, onChange) => {
		if (space === privateFeed) {
			await feedHeld;
		}
		return watch(space, onChange);
	};
	const starting = world.agent.start();
	t.after(() => {
		releaseFeed();
	});
	await world.dispatchFor(taskId);
	await eventually(() => assert.equal(world.offers.length, 1));
	await world.spaces.createTaskSpace(taskId, RIDER);
	await world.authority.putMember(taskSpaceRef(COORDINATOR, taskId), TAXI_ONE, {
		read: true,
		write: true,
	});
	await world.closeDispatch(taskId);
	releaseFeed();
	await assert.rejects(starting, SpaceAccessDeniedError);
	await world.spaces.assign(
		taskId,
		await signedAssignment(world.keys.signer, taskId),
	);
	// Time enough to verify and start the assignment, if anything still followed the task space
	await new Promise<void>((resolve) => setTimeout(resolve, 50));
	assert.deepEqual(world.started, []);
});
