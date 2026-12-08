import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { l } from "@atproto/lex";
import { DEFAULT_BILLING_CONFIG } from "../../../core/coordinator/config/billing_config.js";
import { DEFAULT_TASKS_CONFIG } from "../../../core/coordinator/config/tasks_config.js";
import { createMemoryStores } from "../../../core/coordinator/data/memory_stores.js";
import { monthOf } from "../../../core/coordinator/library/billing_rules.js";
import { ManualClock } from "../../../core/coordinator/library/clock.js";
import { BillingRuntime } from "../../../core/coordinator/runtime/billing.js";
import { TaskRunner } from "../../../core/coordinator/runtime/task_runner.js";
import {
	LocalSimGateway,
	LocalSimSpaceAuthority,
} from "../../../core/protocol/communication/in_memory/at_gateway_localsim.js";
import { AtProtocolNetwork } from "../../../core/protocol/communication/in_memory/at_protocol_network.js";
import type { MatchingEngine } from "../../../core/protocol/interfaces/internal/matching_engine.js";
import type { CoordinatorStores } from "../../../core/protocol/interfaces/internal/stores.js";
import { taskSpaceRef } from "../../../core/protocol/protocol_config/space_definition.js";
import {
	RankingInputError,
	WeightedRanking,
} from "../../../services/matching_service/weighted_ranking.js";
import { AtprotoSpaces } from "../../../services/space_service/atproto_spaces.js";
import { eventually } from "../../gateway/gateway_contract.js";
import { loadSpacePolicies } from "../../services/space_service/space_policies.js";
import {
	COORDINATOR,
	created,
	DOWNTOWN_FEED,
	decline,
	deleted,
	FakeSpaceService,
	fakeMatching,
	fakeRouter,
	fakeSigner,
	NO_ROUNDS_TASKS_CONFIG,
	OPERATOR,
	RIDER,
	registration,
	rideOffer,
	rideRequest,
	START,
	STRANGER,
	seedParticipants,
	TAXI_ONE,
	TAXI_TWO,
	taskIdFor,
} from "../fixtures.js";

// The task lifecycle (core/protocol/interfaces/external/task_lifecycle.md) with fake services and
// a manual clock: every phase, every deadline, and resuming after a restart.

const REQUEST = "com.hivemind-network.requester.request";

interface Harness {
	stores: CoordinatorStores;
	spaces: FakeSpaceService;
	clock: ManualClock;
	runner: TaskRunner;
	errors: unknown[];
}

async function startHarness(
	stores: CoordinatorStores = createMemoryStores(COORDINATOR),
	spaces = new FakeSpaceService(),
	clock = new ManualClock(START),
	matching: MatchingEngine = fakeMatching,
	reportError?: (error: unknown) => void,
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
			onError: (error) => {
				errors.push(error);
				reportError?.(error);
			},
		},
		NO_ROUNDS_TASKS_CONFIG,
	);
	await runner.start();
	return { stores, spaces, clock, runner, errors };
}

async function seededHarness(
	matching: MatchingEngine = fakeMatching,
	reportError?: (error: unknown) => void,
): Promise<Harness> {
	const stores = createMemoryStores(COORDINATOR);
	await seedParticipants(stores);
	return startHarness(stores, undefined, undefined, matching, reportError);
}

// Moves the clock and lets the steps the timers queued run
async function advance(harness: Harness, durationMs: number): Promise<void> {
	harness.clock.advanceBy(durationMs);
	await harness.runner.settled();
}

async function settle(harness: Harness): Promise<void> {
	await harness.runner.settled();
	assert.deepEqual(harness.errors, []);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Collecting and assigning
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("task runner: weighted ranking", () => {
	for (const mode of ["auto", "choose"] as const) {
		test(`${mode} uses all ride criteria to rank accepted offers`, async (context) => {
			const harness = await seededHarness(new WeightedRanking());
			context.after(() => harness.runner.stop());
			const { spaces } = harness;
			const taskId = taskIdFor(`weighted${mode}`);
			spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId, mode)));
			await settle(harness);

			// Equal pickup ETAs leave price and trip time to decide the winner.
			const expensive = rideOffer(taskId, 120);
			assert.ok(expensive.payload);
			const expensivePayload = {
				...expensive.payload,
				price: { amountMinor: 2_000, currency: "USD" },
			};
			expensive.payload = expensivePayload;
			const cheap = rideOffer(taskId, 120);
			assert.ok(cheap.payload);
			const cheapPayload = {
				...cheap.payload,
				price: { amountMinor: 1_000, currency: "USD" },
				tripDurationSeconds: 900,
			};
			cheap.payload = cheapPayload;
			spaces.pushOffer(created(TAXI_ONE, "o1", expensive));
			spaces.pushOffer(created(TAXI_TWO, "o2", cheap));
			await settle(harness);

			if (mode === "auto") {
				assert.equal(spaces.phaseOf(taskId), "assigned");
				assert.equal(spaces.assignments.get(taskId)?.agent, TAXI_TWO);
			} else {
				assert.equal(spaces.phaseOf(taskId), "awaitingSelection");
				assert.deepEqual(
					spaces
						.lastState(taskId)
						?.options?.map(({ optionId, agent, score }) => ({
							optionId,
							agent,
							score,
						})),
					// Against the best offer (ADR-021). Cheap: the best price, and 600 / 900 of the trip
					// time's weight. Expensive: twice the best price, half its weight
					[
						{ optionId: "option-2", agent: TAXI_TWO, score: 967 },
						{ optionId: "option-1", agent: TAXI_ONE, score: 800 },
					],
				);
			}
		});
	}

	test("auto assigns the first arrival when real weighted scores tie", async (context) => {
		const harness = await seededHarness(new WeightedRanking());
		context.after(() => harness.runner.stop());
		const { spaces } = harness;
		const taskId = taskIdFor("weightedtie");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await settle(harness);
		spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 120)));
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 120)));
		await settle(harness);
		assert.equal(spaces.phaseOf(taskId), "assigned");
		assert.equal(spaces.assignments.get(taskId)?.agent, TAXI_TWO);
	});

	test("a ranking that throws ends the task as failed instead of leaving it collecting", async (context) => {
		const failingMatching: MatchingEngine = {
			...fakeMatching,
			rank: async () => {
				throw new RankingInputError(
					"Scoring criteria must have positive total weight",
				);
			},
		};
		const harness = await seededHarness(failingMatching);
		context.after(() => harness.runner.stop());
		const { spaces } = harness;
		const taskId = taskIdFor("rankingfails");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await settle(harness);
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 120)));
		spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 300)));
		await harness.runner.settled();

		// The requester sees the end phase and why, the dispatches close and the error is reported
		assert.equal(spaces.phaseOf(taskId), "failed");
		assert.equal(spaces.lastState(taskId)?.failureReason, "offersNotRankable");
		assert.deepEqual(spaces.closedDispatches, [`${DOWNTOWN_FEED} ${taskId}`]);
		assert.equal(harness.errors.length, 1);
		assert.ok(harness.errors[0] instanceof RankingInputError);
		assert.equal(harness.clock.pendingTimers, 0);
	});

	test("the task still fails when reporting the ranking error throws", async (context) => {
		const rankingError = new RankingInputError("Invalid scoring criteria");
		const reportingError = new Error("Could not report ranking error");
		const failingMatching: MatchingEngine = {
			...fakeMatching,
			rank: async () => {
				throw rankingError;
			},
		};
		const harness = await seededHarness(failingMatching, (error) => {
			if (error === rankingError) {
				throw reportingError;
			}
		});
		context.after(() => harness.runner.stop());
		const { spaces, stores } = harness;
		const taskId = taskIdFor("rankreport");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await settle(harness);
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 120)));
		await settle(harness);

		await advance(harness, 30_000);

		assert.equal((await stores.tasks.get(taskId))?.state.phase, "failed");
		assert.equal(spaces.phaseOf(taskId), "failed");
		assert.deepEqual(spaces.closedDispatches, [`${DOWNTOWN_FEED} ${taskId}`]);
		assert.deepEqual(harness.errors, [rankingError, reportingError]);
		assert.equal(harness.clock.pendingTimers, 0);
	});

	test("the ranking error is still reported when storing the failed phase fails", async (context) => {
		const rankingError = new RankingInputError("Invalid scoring criteria");
		const storageError = new Error("database offline");
		const failingMatching: MatchingEngine = {
			...fakeMatching,
			rank: async () => {
				throw rankingError;
			},
		};
		const harness = await seededHarness(failingMatching);
		context.after(() => harness.runner.stop());
		const { spaces, stores } = harness;
		const put = stores.tasks.put.bind(stores.tasks);
		stores.tasks.put = async (task) => {
			if (task.state.phase === "failed") {
				throw storageError;
			}
			await put(task);
		};
		const taskId = taskIdFor("rankstore");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await settle(harness);
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 120)));
		spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 300)));
		await harness.runner.settled();

		// Both reach onError: the ranking error first, then the failed write
		assert.deepEqual(harness.errors, [rankingError, storageError]);
	});
});

describe("task runner: auto mode", () => {
	test("dispatches, ends early once both taxis answered, and assigns the best offer", async () => {
		const harness = await seededHarness();
		const { spaces, stores } = harness;
		const taskId = taskIdFor("auto");

		// 1. The request opens the task: task space, collecting, one dispatch per feed
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await settle(harness);
		assert.equal(spaces.taskSpaces.get(taskId), RIDER);
		assert.equal(spaces.phaseOf(taskId), "collecting");
		const dispatch = spaces.dispatches.get(`${DOWNTOWN_FEED} ${taskId}`);
		assert.ok(dispatch);
		// Agents see the coarsened request only
		const coarsened = dispatch.payload as unknown as {
			pickup: { uncertaintyMeters: number };
		};
		assert.ok(coarsened.pickup.uncertaintyMeters > 0);

		// 2. Both eligible taxis answer: collection ends without waiting for respondBy
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 120)));
		await settle(harness);

		// 3. The faster pickup wins; the dispatch is closed after the winner joined the task space
		//    (ADR-016), by naming it (ADR-018), and the assignment counted
		assert.equal(spaces.phaseOf(taskId), "assigned");
		assert.equal(spaces.dispatchOpenAtAssign.get(taskId), true);
		assert.equal(spaces.lastState(taskId)?.assignedAgent, TAXI_TWO);
		const assignment = spaces.assignments.get(taskId);
		assert.equal(assignment?.agent, TAXI_TWO);
		assert.equal(assignment?.requester, RIDER);
		assert.deepEqual(
			assignment?.attestation.signature,
			new Uint8Array([1, 2, 3]),
		);
		assert.equal(spaces.hasOpenDispatch(taskId), false);
		assert.deepEqual(spaces.winnersNamed(taskId), [TAXI_TWO]);
		assert.equal(
			await stores.billing.countAssignments(TAXI_TWO, monthOf(START)),
			1,
		);
	});

	test("each state change makes only the writes it adds: the task space and the assignment once", async () => {
		const harness = await seededHarness();
		const { spaces } = harness;
		const taskId = taskIdFor("writesonce");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await settle(harness);
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 120)));
		await settle(harness);
		// The winner reports progress on the way, then the end
		for (const [rkey, status] of [
			["p1", "enRoute"],
			["p2", "completed"],
		]) {
			spaces.pushTaskSpace(
				taskId,
				created(TAXI_TWO, rkey, {
					$type: "com.hivemind-network.agent.progress",
					status,
					createdAt: "2026-11-19T12:10:00.000Z",
				}),
			);
			await settle(harness);
		}

		assert.equal(spaces.phaseOf(taskId), "completed");
		assert.equal(spaces.calls.get("createTaskSpace"), 1);
		assert.equal(spaces.calls.get("assign"), 1);
		// Written while collecting, then once more naming the winner; deleted once it ended
		assert.deepEqual(spaces.closedDispatches, [`${DOWNTOWN_FEED} ${taskId}`]);
		assert.equal(spaces.hasOpenDispatch(taskId), false);
	});

	test("without a covering feed the task ends in noCoverage", async () => {
		const harness = await startHarness();
		await harness.stores.participants.put({
			subject: RIDER,
			role: "requester",
			status: "active",
			registeredAt: "2026-11-19T12:00:00.000Z",
		});
		const taskId = taskIdFor("nocoverage");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await settle(harness);
		assert.equal(harness.spaces.taskSpaces.get(taskId), RIDER);
		assert.equal(harness.spaces.phaseOf(taskId), "noCoverage");
		assert.equal(harness.spaces.dispatches.size, 0);
	});

	test("respondBy closes collection with the offers that arrived", async () => {
		const harness = await seededHarness();
		const taskId = taskIdFor("deadline");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		harness.spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "collecting");

		// The feed's answer window is 30 s
		await advance(harness, 30_000);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
		assert.equal(harness.spaces.assignments.get(taskId)?.agent, TAXI_ONE);

		// An offer after respondBy changes nothing
		harness.spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 10)));
		await settle(harness);
		assert.equal(harness.spaces.assignments.get(taskId)?.agent, TAXI_ONE);
	});

	test("an agent that lost its access after it offered does not win; the next eligible one does", async () => {
		const harness = await seededHarness();
		const { spaces, stores } = harness;
		const taskId = taskIdFor("revoked");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 120)));
		await settle(harness);

		// 1. The faster taxi is suspended after it offered; the other taxi's answer ends collection
		await stores.participants.put(registration(TAXI_TWO, "agent", "suspended"));
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		await settle(harness);

		// 2. The best offer's agent can no longer read the feed, so the next eligible one wins
		assert.equal(spaces.phaseOf(taskId), "assigned");
		assert.equal(spaces.assignments.get(taskId)?.agent, TAXI_ONE);
		assert.equal(
			await stores.billing.countAssignments(TAXI_TWO, monthOf(START)),
			0,
		);
	});

	test("with no accepting agent still eligible at respondBy, the task ends in noOffers", async () => {
		const harness = await seededHarness();
		const { spaces, stores } = harness;
		const taskId = taskIdFor("allrevoked");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		await settle(harness);

		// The operator's payment fails before the answer window (30 s) ends
		await stores.participants.put(
			registration(OPERATOR, "operator", "suspended"),
		);
		await advance(harness, 30_000);
		assert.equal(spaces.phaseOf(taskId), "noOffers");
		assert.equal(spaces.assignments.size, 0);
	});

	test("only declines end in noOffers", async () => {
		const harness = await seededHarness();
		const taskId = taskIdFor("declines");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		harness.spaces.pushOffer(created(TAXI_ONE, "o1", decline(taskId)));
		harness.spaces.pushOffer(created(TAXI_TWO, "o2", decline(taskId)));
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "noOffers");
		assert.equal(harness.spaces.assignments.size, 0);
	});

	test("offers from unregistered agents and requests from unregistered requesters are dropped", async () => {
		const harness = await seededHarness();
		const taskId = taskIdFor("strangers");

		harness.spaces.pushRequest(
			created(STRANGER, "r1", rideRequest(taskIdFor("other"))),
		);
		harness.spaces.pushRequest(created(RIDER, "r2", rideRequest(taskId)));
		harness.spaces.pushOffer(created(STRANGER, "o1", rideOffer(taskId, 1)));
		await settle(harness);

		assert.equal(harness.spaces.taskSpaces.has(taskIdFor("other")), false);
		const task = await harness.stores.tasks.get(taskId);
		assert.deepEqual(task?.offers, []);
	});

	test("a later offer from the same agent replaces its first one, a deleted one is withdrawn", async () => {
		const harness = await seededHarness();
		const taskId = taskIdFor("replace");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		harness.spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		harness.spaces.pushOffer(created(TAXI_ONE, "o2", rideOffer(taskId, 200)));
		await settle(harness);
		let task = await harness.stores.tasks.get(taskId);
		assert.deepEqual(
			task?.offers.map(({ rkey }) => rkey),
			["o2"],
		);

		harness.spaces.pushOffer(
			deleted(TAXI_ONE, "com.hivemind-network.agent.offer", "o2"),
		);
		await settle(harness);
		task = await harness.stores.tasks.get(taskId);
		assert.deepEqual(task?.offers, []);
	});

	test("an offer deleted while its eligibility is checked is neither stored nor ends collection", async () => {
		const harness = await seededHarness();
		const taskId = taskIdFor("deletedduring");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		harness.spaces.pushOffer(created(TAXI_TWO, "d1", decline(taskId)));
		await settle(harness);

		// Hold taxi one's eligibility check (it reads the feed) until its offer is deleted
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { publicIndex } = harness.stores;
		const getFeed = publicIndex.getFeed.bind(publicIndex);
		let held = false;
		publicIndex.getFeed = async (uri) => {
			if (!held) {
				held = true;
				await gate;
			}
			return getFeed(uri);
		};
		harness.spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 60)));
		await new Promise((resolve) => setImmediate(resolve));
		harness.spaces.pushOffer(
			deleted(TAXI_ONE, "com.hivemind-network.agent.offer", "o1"),
		);
		release();
		await settle(harness);

		// Only taxi two has answered, so the task still waits for respondBy
		const task = await harness.stores.tasks.get(taskId);
		assert.equal(task?.state.phase, "collecting");
		assert.deepEqual(
			task?.offers.map(({ agent }) => agent),
			[TAXI_TWO],
		);
	});

	test("an offer deleted while the end of collection is checked does not end it", async () => {
		const harness = await seededHarness();
		const taskId = taskIdFor("deletedatend");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		harness.spaces.pushOffer(created(TAXI_TWO, "d1", decline(taskId)));
		await settle(harness);

		// Taxi one's offer is stored; hold the runner right after, before it checks whether everyone
		// asked has answered, until the offer is deleted
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached = () => {};
		const held = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const { tasks } = harness.stores;
		const put = tasks.put.bind(tasks);
		let holding = true;
		tasks.put = async (task) => {
			await put(task);
			if (holding && task.offers.some(({ agent }) => agent === TAXI_ONE)) {
				holding = false;
				reached();
				await gate;
			}
		};
		harness.spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 60)));
		await held;
		harness.spaces.pushOffer(
			deleted(TAXI_ONE, "com.hivemind-network.agent.offer", "o1"),
		);
		release();
		await settle(harness);

		// The deletion withdrew the offer before collection could end on it
		const task = await harness.stores.tasks.get(taskId);
		assert.equal(task?.state.phase, "collecting");
		assert.equal(harness.spaces.assignments.size, 0);
		assert.deepEqual(
			task?.offers.map(({ agent }) => agent),
			[TAXI_TWO],
		);
	});
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Choose mode
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("task runner: choose mode", () => {
	async function awaitingSelection(name: string) {
		const harness = await seededHarness();
		const taskId = taskIdFor(name);
		harness.spaces.pushRequest(
			created(RIDER, "r1", rideRequest(taskId, "choose")),
		);
		harness.spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		harness.spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 120)));
		await settle(harness);
		return { harness, taskId };
	}

	test("the requester sees ranked options with headlines and picks one", async () => {
		const { harness, taskId } = await awaitingSelection("choose");
		const state = harness.spaces.lastState(taskId);
		assert.equal(state?.phase, "awaitingSelection");
		assert.deepEqual(
			state?.options?.map(({ agent }) => agent),
			[TAXI_TWO, TAXI_ONE],
		);
		assert.equal(state?.options?.[0].headline, "Pickup in 2 min · $14.50");
		assert.ok(state?.selectBy);

		// Picking the second-ranked option assigns it
		const chosen = state?.options?.[1].optionId ?? "";
		const selection = {
			$type: "com.hivemind-network.requester.selection",
			optionId: chosen,
			createdAt: "2026-11-19T12:00:05.000Z",
		};
		harness.spaces.pushTaskSpace(taskId, created(STRANGER, "self", selection));
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "awaitingSelection");

		harness.spaces.pushTaskSpace(taskId, created(RIDER, "self", selection));
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
		assert.equal(harness.spaces.assignments.get(taskId)?.agent, TAXI_ONE);
	});

	test("the options leave out an agent that lost its access before ranking", async () => {
		const harness = await seededHarness();
		const { spaces, stores } = harness;
		const taskId = taskIdFor("chooselisted");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId, "choose")));
		spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 120)));
		await settle(harness);

		// The faster taxi is suspended after it offered; the other taxi's answer ends collection
		await stores.participants.put(registration(TAXI_TWO, "agent", "suspended"));
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		await settle(harness);
		assert.equal(spaces.phaseOf(taskId), "awaitingSelection");
		assert.deepEqual(
			spaces.lastState(taskId)?.options?.map(({ agent }) => agent),
			[TAXI_ONE],
		);
	});

	test("a selected agent that lost its access meanwhile falls back to the next eligible option", async () => {
		const { harness, taskId } = await awaitingSelection("chooserevoked");
		const state = harness.spaces.lastState(taskId);
		assert.deepEqual(
			state?.options?.map(({ agent }) => agent),
			[TAXI_TWO, TAXI_ONE],
		);

		// The rider picks the first option after its taxi was suspended
		await harness.stores.participants.put(
			registration(TAXI_TWO, "agent", "suspended"),
		);
		const selection = {
			$type: "com.hivemind-network.requester.selection",
			optionId: state?.options?.[0].optionId ?? "",
			createdAt: "2026-11-19T12:00:05.000Z",
		};
		harness.spaces.pushTaskSpace(taskId, created(RIDER, "self", selection));
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
		assert.equal(harness.spaces.assignments.get(taskId)?.agent, TAXI_ONE);
	});

	test("no selection before selectBy ends in expired", async () => {
		const { harness, taskId } = await awaitingSelection("expire");
		await advance(harness, DEFAULT_TASKS_CONFIG.selectionWindowMs);
		assert.equal(harness.spaces.phaseOf(taskId), "expired");
		assert.equal(harness.spaces.isWatched(taskId), false);
		assert.equal(harness.spaces.hasOpenDispatch(taskId), false);
	});

	// An agent looks at the task space once its dispatches close: it won if the space opens
	// (ADR-016). So they stay open while the requester selects and close after the winner joined
	test("the dispatches stay open while the requester selects, and close once the winner joined", async () => {
		const { harness, taskId } = await awaitingSelection("chooseclose");
		assert.equal(harness.spaces.hasOpenDispatch(taskId), true);

		const state = harness.spaces.lastState(taskId);
		harness.spaces.pushTaskSpace(
			taskId,
			created(RIDER, "self", {
				$type: "com.hivemind-network.requester.selection",
				optionId: state?.options?.[0].optionId ?? "",
				createdAt: "2026-11-19T12:00:05.000Z",
			}),
		);
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
		assert.equal(harness.spaces.dispatchOpenAtAssign.get(taskId), true);
		assert.equal(harness.spaces.hasOpenDispatch(taskId), false);
	});
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// End phases
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("task runner: end phases", () => {
	test("deleting the request cancels the task and closes its dispatches", async () => {
		const harness = await seededHarness();
		const taskId = taskIdFor("cancel");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await settle(harness);

		harness.spaces.pushRequest(deleted(RIDER, REQUEST, "r1"));
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "cancelled");
		assert.deepEqual(harness.spaces.closedDispatches, [
			`${DOWNTOWN_FEED} ${taskId}`,
		]);
		assert.equal(harness.clock.pendingTimers, 0);
	});

	test("only the assigned agent's progress completes the task", async () => {
		const harness = await seededHarness();
		const taskId = taskIdFor("complete");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		harness.spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		harness.spaces.pushOffer(created(TAXI_TWO, "o2", decline(taskId)));
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");

		const progress = (status: string) => ({
			$type: "com.hivemind-network.agent.progress",
			status,
			createdAt: "2026-11-19T12:10:00.000Z",
		});
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_TWO, "p1", progress("completed")),
		);
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p2", progress("enRoute")),
		);
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");

		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p3", progress("completed")),
		);
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "completed");
		assert.equal(harness.spaces.lastState(taskId)?.assignedAgent, TAXI_ONE);
	});
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// The assigned agent's start (ADR-010)
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A task assigned to TAXI_ONE: it offers, TAXI_TWO declines, so collection ends at once
async function assignedToTaxiOne(harness: Harness, name: string) {
	const taskId = taskIdFor(name);
	harness.spaces.pushRequest(created(RIDER, `r-${name}`, rideRequest(taskId)));
	harness.spaces.pushOffer(
		created(TAXI_ONE, `o1-${name}`, rideOffer(taskId, 300)),
	);
	harness.spaces.pushOffer(created(TAXI_TWO, `o2-${name}`, decline(taskId)));
	await settle(harness);
	assert.equal(harness.spaces.phaseOf(taskId), "assigned");
	assert.equal(harness.spaces.lastState(taskId)?.assignedAgent, TAXI_ONE);
	return taskId;
}

const progressRecord = (status: string) => ({
	$type: "com.hivemind-network.agent.progress",
	status,
	createdAt: "2026-11-19T12:10:00.000Z",
});

describe("task runner: the assigned agent's start", () => {
	test("a task whose agent reports nothing within the start window fails, and the agent is free again", async () => {
		const harness = await seededHarness();
		const first = await assignedToTaxiOne(harness, "silent");

		await advance(harness, DEFAULT_TASKS_CONFIG.startWindowMs - 1);
		assert.equal(harness.spaces.phaseOf(first), "assigned");
		await advance(harness, 1);
		assert.equal(harness.spaces.phaseOf(first), "failed");
		assert.equal(harness.spaces.lastState(first)?.assignedAgent, TAXI_ONE);
		assert.equal(
			harness.spaces.lastState(first)?.failureReason,
			"agentDidNotStart",
		);

		// ADR-008: the failed task no longer holds the taxi, so it can take the next one
		await assignedToTaxiOne(harness, "next");
	});

	test("the agent's first progress lifts the start deadline", async () => {
		const harness = await seededHarness();
		const taskId = await assignedToTaxiOne(harness, "started");
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p1", progressRecord("accepted")),
		);
		await settle(harness);

		await advance(harness, 10 * DEFAULT_TASKS_CONFIG.startWindowMs);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p2", progressRecord("completed")),
		);
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "completed");
	});

	test("the agent's own failure report ends the task as failed by the agent", async () => {
		const harness = await seededHarness();
		const taskId = await assignedToTaxiOne(harness, "reported");
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p1", progressRecord("failed")),
		);
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "failed");
		assert.equal(
			harness.spaces.lastState(taskId)?.failureReason,
			"agentReported",
		);
	});

	test("after a restart the start window counts once the task space is followed again", async () => {
		const first = await seededHarness();
		const taskId = await assignedToTaxiOne(first, "slow-restart");
		await first.runner.stop();

		// The task space cannot be followed for longer than the start window
		const spaces = new FakeSpaceService();
		const releaseWatches = spaces.holdWatches();
		const starting = startHarness(first.stores, spaces, first.clock);
		for (let turn = 0; turn < 20; turn++) {
			await new Promise((resolve) => setImmediate(resolve));
		}
		first.clock.advanceBy(2 * DEFAULT_TASKS_CONFIG.startWindowMs);
		releaseWatches();
		const second = await starting;

		// Progress written while the coordinator was down arrives with the first sync
		second.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p1", progressRecord("accepted")),
		);
		await settle(second);
		await advance(second, 2 * DEFAULT_TASKS_CONFIG.startWindowMs);
		assert.equal(second.spaces.phaseOf(taskId), "assigned");
	});

	test("progress from anyone but the assigned agent does not count as its start", async () => {
		const harness = await seededHarness();
		const taskId = await assignedToTaxiOne(harness, "impostor");
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_TWO, "p1", progressRecord("accepted")),
		);
		await settle(harness);
		await advance(harness, DEFAULT_TASKS_CONFIG.startWindowMs);
		assert.equal(harness.spaces.phaseOf(taskId), "failed");
	});

	test("a start deadline whose write fails is tried again", async () => {
		const harness = await seededHarness();
		const taskId = await assignedToTaxiOne(harness, "retried");
		const put = harness.stores.tasks.put.bind(harness.stores.tasks);
		let failures = 0;
		harness.stores.tasks.put = async (task) => {
			if (task.state.phase === "failed" && failures++ === 0) {
				throw new Error("temporary database failure");
			}
			await put(task);
		};
		await advance(harness, DEFAULT_TASKS_CONFIG.startWindowMs);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
		await advance(harness, DEFAULT_TASKS_CONFIG.firstRetryDelayMs);
		assert.equal(harness.spaces.phaseOf(taskId), "failed");
		assert.equal(harness.errors.length, 1);
	});

	test("an agent that started is not failed when storing its start fails", async () => {
		const harness = await seededHarness();
		const taskId = await assignedToTaxiOne(harness, "unstored");
		const put = harness.stores.tasks.put.bind(harness.stores.tasks);
		harness.stores.tasks.put = async (task) => {
			if (
				task.state.phase === "assigned" &&
				task.agentStartedAt !== undefined
			) {
				throw new Error("temporary database failure");
			}
			await put(task);
		};
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p1", progressRecord("accepted")),
		);
		await harness.runner.settled();
		assert.equal(harness.errors.length, 1);
		await advance(harness, 10 * DEFAULT_TASKS_CONFIG.startWindowMs);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
		harness.stores.tasks.put = put;
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p2", progressRecord("completed")),
		);
		await harness.runner.settled();
		assert.equal(harness.errors.length, 1);
		assert.equal(harness.spaces.phaseOf(taskId), "completed");
		assert.ok((await harness.stores.tasks.get(taskId))?.agentStartedAt);
	});

	test("after a restart an agent that has not started gets a full start window again", async () => {
		const first = await seededHarness();
		const taskId = await assignedToTaxiOne(first, "restart");
		await advance(first, DEFAULT_TASKS_CONFIG.startWindowMs - 10_000);
		await first.runner.stop();

		// Down for 20 s: the original deadline passes meanwhile
		first.clock.advanceBy(20_000);
		const second = await startHarness(
			first.stores,
			new FakeSpaceService(),
			first.clock,
		);
		await settle(second);
		assert.equal(second.spaces.phaseOf(taskId), "assigned");

		await advance(second, DEFAULT_TASKS_CONFIG.startWindowMs - 1);
		assert.equal(second.spaces.phaseOf(taskId), "assigned");
		await advance(second, 1);
		assert.equal(second.spaces.phaseOf(taskId), "failed");
	});
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// An agent that drops its task (ADR-024)
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// An agent's status in the offer intake, as the SDK writes it (agent.status, rkey self)
const statusRecord = (operationalStatus: "available" | "busy") => ({
	$type: "com.hivemind-network.agent.status",
	operationalStatus,
	updatedAt: "2026-11-19T12:10:00.000Z",
});

function reportStatus(
	harness: Harness,
	operationalStatus: "available" | "busy",
): void {
	harness.spaces.pushOffer(
		created(TAXI_ONE, "self", statusRecord(operationalStatus)),
	);
}

// A task assigned to TAXI_ONE that it has started: it reported accepted
async function startedByTaxiOne(harness: Harness, name: string) {
	const taskId = await assignedToTaxiOne(harness, name);
	harness.spaces.pushTaskSpace(
		taskId,
		created(TAXI_ONE, "p1", progressRecord("accepted")),
	);
	await settle(harness);
	return taskId;
}

describe("task runner: an agent that drops its task", () => {
	test("a started agent that says it is available again and stays silent loses the task, and is free again", async () => {
		const harness = await seededHarness();
		const taskId = await startedByTaxiOne(harness, "dropped");
		// Restarted in the middle of the task: it knows nothing of it and reports as free
		reportStatus(harness, "available");
		await settle(harness);

		await advance(harness, DEFAULT_TASKS_CONFIG.abandonWindowMs - 1);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
		await advance(harness, 1);
		assert.equal(harness.spaces.phaseOf(taskId), "failed");
		assert.equal(harness.spaces.lastState(taskId)?.assignedAgent, TAXI_ONE);
		assert.equal(
			harness.spaces.lastState(taskId)?.failureReason,
			"agentAbandoned",
		);

		// ADR-008: the task no longer holds the taxi, so it can take the next one
		await assignedToTaxiOne(harness, "next");
	});

	test("an agent that never says it is available keeps its task, however long it takes", async () => {
		const harness = await seededHarness();
		const taskId = await startedByTaxiOne(harness, "long");
		reportStatus(harness, "busy");
		await settle(harness);

		await advance(harness, 100 * DEFAULT_TASKS_CONFIG.abandonWindowMs);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
	});

	test("busy again calls the window off", async () => {
		const harness = await seededHarness();
		const taskId = await startedByTaxiOne(harness, "busy-again");
		// A status written just before the assignment arrived overtakes the one after it
		reportStatus(harness, "available");
		await settle(harness);
		await advance(harness, DEFAULT_TASKS_CONFIG.abandonWindowMs - 1);
		reportStatus(harness, "busy");
		await settle(harness);

		await advance(harness, 10 * DEFAULT_TASKS_CONFIG.abandonWindowMs);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
	});

	test("progress calls the window off, and the task ends as the agent reports", async () => {
		const harness = await seededHarness();
		const taskId = await startedByTaxiOne(harness, "goes-on");
		reportStatus(harness, "available");
		await settle(harness);
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p2", progressRecord("enRoute")),
		);
		await settle(harness);

		await advance(harness, 10 * DEFAULT_TASKS_CONFIG.abandonWindowMs);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p3", progressRecord("completed")),
		);
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "completed");
	});

	test("a task whose end arrives after the agent's available status is completed, not failed", async () => {
		const harness = await seededHarness();
		const taskId = await startedByTaxiOne(harness, "end-late");
		// The task is over: the status reaches the coordinator before the last progress
		reportStatus(harness, "available");
		await settle(harness);
		await advance(harness, DEFAULT_TASKS_CONFIG.abandonWindowMs - 1);
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p2", progressRecord("completed")),
		);
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(taskId), "completed");

		await advance(harness, 10 * DEFAULT_TASKS_CONFIG.abandonWindowMs);
		assert.equal(harness.spaces.phaseOf(taskId), "completed");
	});

	test("the window counts from the first available status; later ones do not put it off", async () => {
		const harness = await seededHarness();
		const taskId = await startedByTaxiOne(harness, "repeats");
		reportStatus(harness, "available");
		await settle(harness);
		// A free taxi that moves reports again and again
		await advance(harness, DEFAULT_TASKS_CONFIG.abandonWindowMs - 20_000);
		reportStatus(harness, "available");
		await settle(harness);
		await advance(harness, 19_999);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
		await advance(harness, 1);
		assert.equal(harness.spaces.phaseOf(taskId), "failed");
	});

	test("an available status from before the agent started does not count", async () => {
		const harness = await seededHarness();
		const taskId = await assignedToTaxiOne(harness, "before-start");
		// Free when it was assigned, as every agent is; then it starts
		reportStatus(harness, "available");
		await settle(harness);
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p1", progressRecord("accepted")),
		);
		await settle(harness);

		await advance(harness, 10 * DEFAULT_TASKS_CONFIG.abandonWindowMs);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
	});

	test("after a restart of both, the task an agent no longer knows ends and the agent is free", async () => {
		const first = await seededHarness();
		const taskId = await startedByTaxiOne(first, "both-restart");
		await first.runner.stop();

		// The coordinator resumes the task; the restarted agent reports as free
		const second = await startHarness(
			first.stores,
			new FakeSpaceService(),
			first.clock,
		);
		await settle(second);
		assert.equal(second.spaces.phaseOf(taskId), "assigned");
		reportStatus(second, "available");
		await settle(second);

		await advance(second, DEFAULT_TASKS_CONFIG.abandonWindowMs - 1);
		assert.equal(second.spaces.phaseOf(taskId), "assigned");
		await advance(second, 1);
		assert.equal(second.spaces.phaseOf(taskId), "failed");
		assert.equal(
			second.spaces.lastState(taskId)?.failureReason,
			"agentAbandoned",
		);
		await assignedToTaxiOne(second, "after-restart");
	});
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Restart
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("task runner: restart", () => {
	test("a collecting task resumes with its dispatch and deadline", async () => {
		const first = await seededHarness();
		const taskId = taskIdFor("resume");
		first.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		first.spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		await settle(first);
		await first.runner.stop();

		// Same stores, new process: the dispatch is written again and respondBy still applies
		const second = await startHarness(
			first.stores,
			new FakeSpaceService(),
			first.clock,
		);
		await settle(second);
		assert.equal(second.spaces.phaseOf(taskId), "collecting");
		assert.ok(second.spaces.dispatches.has(`${DOWNTOWN_FEED} ${taskId}`));

		await advance(second, 30_000);
		assert.equal(second.spaces.phaseOf(taskId), "assigned");
		assert.equal(second.spaces.assignments.get(taskId)?.agent, TAXI_ONE);
	});
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Record identity
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("task runner: record identity", () => {
	test("changing a request record to a new task ID opens no second task", async () => {
		const harness = await seededHarness();
		const first = taskIdFor("first");
		const second = taskIdFor("second");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(first)));
		await settle(harness);

		harness.spaces.pushRequest({
			...created(RIDER, "r1", rideRequest(second)),
			action: "update",
		});
		await settle(harness);
		assert.equal(await harness.stores.tasks.get(second), undefined);
		assert.equal(harness.spaces.taskSpaces.has(second), false);

		// Deleting the record still cancels the task it opened
		harness.spaces.pushRequest(deleted(RIDER, REQUEST, "r1"));
		await settle(harness);
		assert.equal(harness.spaces.phaseOf(first), "cancelled");
	});

	test("an offer record cannot move to another task", async () => {
		const harness = await seededHarness();
		const first = taskIdFor("offerone");
		const second = taskIdFor("offertwo");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(first)));
		harness.spaces.pushRequest(created(RIDER, "r2", rideRequest(second)));
		harness.spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(first, 300)));
		await settle(harness);

		harness.spaces.pushOffer({
			...created(TAXI_ONE, "o1", rideOffer(second, 120)),
			action: "update",
		});
		await settle(harness);
		assert.deepEqual((await harness.stores.tasks.get(second))?.offers, []);
		assert.equal((await harness.stores.tasks.get(first))?.offers.length, 1);
	});
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Failed start
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("task runner: failed start", () => {
	test("a failed start leaves no intake subscribed", async () => {
		const spaces = new FakeSpaceService();
		spaces.watchOfferIntake = async () => {
			throw new Error("offer intake unreachable");
		};
		await assert.rejects(
			startHarness(createMemoryStores(COORDINATOR), spaces),
			/offer intake unreachable/,
		);
		assert.equal(spaces.watchedIntakes(), 0);
	});
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Failed writes
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("task runner: failed writes", () => {
	const RETRY_MS = DEFAULT_TASKS_CONFIG.firstRetryDelayMs;

	const progress = (status: string) => ({
		$type: "com.hivemind-network.agent.progress",
		status,
		createdAt: "2026-11-19T12:10:00.000Z",
	});

	// A task assigned to TAXI_ONE (TAXI_TWO declines, so collection ends at once)
	async function assignedTask(harness: Harness, name: string) {
		const taskId = taskIdFor(name);
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		harness.spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		harness.spaces.pushOffer(created(TAXI_TWO, "o2", decline(taskId)));
		await harness.runner.settled();
		return taskId;
	}

	test("a task that closed early still ends at respondBy if its assignment failed to store", async () => {
		const harness = await seededHarness();
		const { spaces, stores } = harness;
		const taskId = taskIdFor("earlyclose");
		spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await settle(harness);

		// 1. The database refuses the assigned phase until after the answer window (30 s)
		const put = stores.tasks.put.bind(stores.tasks);
		let failing = true;
		stores.tasks.put = async (task) => {
			if (failing && task.state.phase === "assigned") {
				throw new Error("temporary database failure");
			}
			await put(task);
		};

		// 2. Both taxis answer, so collection ends early, but the assignment is not stored. The
		//    offer's retries after respondBy no longer end collection; the deadline must
		spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 120)));
		await harness.runner.settled();
		assert.equal(spaces.phaseOf(taskId), "collecting");
		await advance(harness, 30_000);
		assert.equal(spaces.phaseOf(taskId), "collecting");

		// 3. Once the database is back, the collection deadline's retry assigns the task
		failing = false;
		await advance(harness, RETRY_MS);
		assert.equal(spaces.phaseOf(taskId), "assigned");
		assert.equal(spaces.assignments.get(taskId)?.agent, TAXI_TWO);
		assert.ok(harness.errors.length > 0);
	});

	test("an end phase that fails to publish is retried until the requester sees it", async () => {
		const harness = await seededHarness();
		const taskId = await assignedTask(harness, "endretry");
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");

		harness.spaces.failNext("writeTaskState");
		harness.spaces.pushTaskSpace(
			taskId,
			created(TAXI_ONE, "p1", progress("completed")),
		);
		await harness.runner.settled();
		assert.equal(harness.errors.length, 1);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
		assert.equal((await harness.stores.tasks.get(taskId))?.published, false);

		await advance(harness, RETRY_MS);
		assert.equal(harness.spaces.phaseOf(taskId), "completed");
		assert.equal((await harness.stores.tasks.get(taskId))?.published, true);
		assert.equal(harness.clock.pendingTimers, 0);
	});

	test("noCoverage is published even if the task space cannot be created at first, also after a restart", async () => {
		const stores = createMemoryStores(COORDINATOR);
		await stores.participants.put({
			subject: RIDER,
			role: "requester",
			status: "active",
			registeredAt: "2026-11-19T12:00:00.000Z",
		});
		const first = await startHarness(stores);
		const taskId = taskIdFor("nocoverageretry");
		first.spaces.failNext("createTaskSpace");
		first.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await first.runner.settled();
		assert.equal(first.errors.length, 1);
		assert.equal(first.spaces.phaseOf(taskId), undefined);

		// The coordinator stops before the retry; the next start publishes the ended task
		await first.runner.stop();
		assert.equal(first.clock.pendingTimers, 0);
		const second = await startHarness(
			stores,
			new FakeSpaceService(),
			first.clock,
		);
		await settle(second);
		assert.equal(second.spaces.taskSpaces.get(taskId), RIDER);
		assert.equal(second.spaces.phaseOf(taskId), "noCoverage");
	});

	test("a selection phase that fails to publish still expires at selectBy", async () => {
		const harness = await seededHarness();
		const taskId = taskIdFor("selectretry");
		harness.spaces.pushRequest(
			created(RIDER, "r1", rideRequest(taskId, "choose")),
		);
		await harness.runner.settled();

		harness.spaces.failNext("writeTaskState");
		harness.spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		harness.spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 120)));
		await harness.runner.settled();
		assert.equal(harness.errors.length, 1);
		assert.equal(harness.spaces.phaseOf(taskId), "collecting");
		assert.equal(
			(await harness.stores.tasks.get(taskId))?.state.phase,
			"awaitingSelection",
		);

		// The retry shows the options; the deadline was armed regardless
		await advance(harness, DEFAULT_TASKS_CONFIG.selectionWindowMs);
		const phases = harness.spaces.states.get(taskId)?.map(({ phase }) => phase);
		assert.deepEqual(phases, ["collecting", "awaitingSelection", "expired"]);
	});

	test("a dispatch that fails to close does not stop the assignment, and is closed later", async () => {
		const harness = await seededHarness();
		const taskId = taskIdFor("closeretry");
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		await harness.runner.settled();

		// Closing it is the write that names the winner (ADR-018)
		harness.spaces.failNext("writeDispatch");
		harness.spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
		harness.spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 120)));
		await harness.runner.settled();
		assert.equal(harness.errors.length, 1);
		assert.equal(
			(await harness.stores.tasks.get(taskId))?.state.phase,
			"assigned",
		);

		await advance(harness, RETRY_MS);
		assert.equal(harness.spaces.phaseOf(taskId), "assigned");
		assert.equal(harness.spaces.assignments.get(taskId)?.agent, TAXI_TWO);
		assert.equal(harness.spaces.hasOpenDispatch(taskId), false);
		assert.deepEqual(harness.spaces.winnersNamed(taskId), [TAXI_TWO]);
	});

	test("a task that fails to resume is retried on its own; the others resume", async () => {
		const first = await seededHarness();
		const one = taskIdFor("resumeone");
		const two = taskIdFor("resumetwo");
		first.spaces.pushRequest(created(RIDER, "r1", rideRequest(one)));
		first.spaces.pushRequest(created(RIDER, "r2", rideRequest(two)));
		await settle(first);
		await first.runner.stop();

		const spaces = new FakeSpaceService();
		spaces.failNext("createTaskSpace");
		const second = await startHarness(first.stores, spaces, first.clock);
		await second.runner.settled();
		assert.equal(second.errors.length, 1);
		assert.equal(spaces.taskSpaces.size, 1);

		await advance(second, RETRY_MS);
		assert.equal(spaces.phaseOf(one), "collecting");
		assert.equal(spaces.phaseOf(two), "collecting");
		assert.ok(spaces.dispatches.has(`${DOWNTOWN_FEED} ${one}`));
		assert.ok(spaces.dispatches.has(`${DOWNTOWN_FEED} ${two}`));
	});

	test("an assignment is billed exactly once, after a billing failure and after a restart", async () => {
		const stores = createMemoryStores(COORDINATOR);
		await seedParticipants(stores);
		const { billing } = stores;
		let billingFailures = 1;
		stores.billing = {
			recordAssignment: async (taskId, agent, month) => {
				if (billingFailures > 0) {
					billingFailures -= 1;
					throw new Error("billing store unreachable (test)");
				}
				return billing.recordAssignment(taskId, agent, month);
			},
			countAssignments: (agent, month) =>
				billing.countAssignments(agent, month),
		};
		const first = await startHarness(stores);
		const taskId = await assignedTask(first, "billonce");
		assert.equal(first.errors.length, 1);
		assert.equal(await billing.countAssignments(TAXI_ONE, monthOf(START)), 0);

		await advance(first, RETRY_MS);
		assert.equal(first.spaces.phaseOf(taskId), "assigned");
		assert.equal(await billing.countAssignments(TAXI_ONE, monthOf(START)), 1);

		// A restart publishes the running task again; billing does not count it twice
		await first.runner.stop();
		const second = await startHarness(
			stores,
			new FakeSpaceService(),
			first.clock,
		);
		await settle(second);
		assert.equal(second.spaces.assignments.get(taskId)?.agent, TAXI_ONE);
		assert.equal(await billing.countAssignments(TAXI_ONE, monthOf(START)), 1);
	});

	test("a task space watch that is set up while the runner stops is closed", async () => {
		const harness = await seededHarness();
		const taskId = taskIdFor("watchstop");
		const releaseWatches = harness.spaces.holdWatches();
		harness.spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId)));
		// Let the task reach the held watch
		await new Promise((resolve) => setImmediate(resolve));

		const stopping = harness.runner.stop();
		releaseWatches();
		await stopping;
		assert.equal(harness.spaces.isWatched(taskId), false);
		assert.equal(harness.clock.pendingTimers, 0);
	});

	test("coordinator receives rider selection and taxi progress through the task space", async () => {
		const network = new AtProtocolNetwork();
		const coordinator = new LocalSimGateway(network, COORDINATOR);
		const rider = new LocalSimGateway(network, RIDER);
		const taxi = new LocalSimGateway(network, TAXI_ONE);
		const taskSpaces = new AtprotoSpaces(
			{
				coordinator: COORDINATOR,
				gateway: coordinator,
				authority: new LocalSimSpaceAuthority(network, COORDINATOR),
			},
			await loadSpacePolicies(COORDINATOR),
		);

		// Feed the request and offers through the existing fixtures
		// The four task-space methods use AtprotoSpaces, so selection and progress
		// have to reach the coordinator through its space subscription
		const spaces = new FakeSpaceService();
		spaces.createTaskSpace = taskSpaces.createTaskSpace.bind(taskSpaces);
		spaces.writeTaskState = taskSpaces.writeTaskState.bind(taskSpaces);
		spaces.assign = taskSpaces.assign.bind(taskSpaces);
		spaces.watchTaskSpace = taskSpaces.watchTaskSpace.bind(taskSpaces);

		const stores = createMemoryStores(COORDINATOR);
		await seedParticipants(stores);
		const harness = await startHarness(stores, spaces);
		const taskId = taskIdFor("selection");
		const space = taskSpaceRef(COORDINATOR, taskId);

		try {
			spaces.pushRequest(created(RIDER, "r1", rideRequest(taskId, "choose")));
			await settle(harness);
			spaces.pushOffer(created(TAXI_ONE, "o1", rideOffer(taskId, 300)));
			spaces.pushOffer(created(TAXI_TWO, "o2", rideOffer(taskId, 120)));
			await settle(harness);

			const task = await stores.tasks.get(taskId);
			assert.equal(task?.state.phase, "awaitingSelection");
			const choice = task.state.options?.find(
				(option) => option.agent === TAXI_ONE,
			);
			assert.ok(choice);

			// Pick the slower taxi so the test can tell whether the coordinator
			// followed the rider's choice. The faster taxi would win on ranking
			const selection = "com.hivemind-network.requester.selection";
			await rider.putSpaceRecord(
				space,
				selection,
				"self",
				l.asUnknown$TypedObject({
					$type: selection,
					optionId: choice.optionId,
					createdAt: "2026-11-19T12:00:05.000Z",
				}),
			);

			await eventually(async () => {
				const assigned = await stores.tasks.get(taskId);
				assert.equal(assigned?.state.phase, "assigned");
				assert.equal(assigned?.state.assignedAgent, TAXI_ONE);
			});
			// Seeing "assigned" in the store can happen before the space access
			// update finishes. Let the coordinator finish before the taxi posts progress
			await settle(harness);

			const progress = "com.hivemind-network.agent.progress";
			await taxi.putSpaceRecord(
				space,
				progress,
				"3m5abcde23456",
				l.asUnknown$TypedObject({
					$type: progress,
					status: "completed",
					createdAt: "2026-11-19T12:10:00.000Z",
				}),
			);

			// The write goes through the simulator. Wait for the coordinator's
			// watcher to process it and mark the task completed in the store
			await eventually(async () => {
				assert.equal(
					(await stores.tasks.get(taskId))?.state.phase,
					"completed",
				);
			});
			await settle(harness);
		} finally {
			await harness.runner.stop();
		}
	});
});
