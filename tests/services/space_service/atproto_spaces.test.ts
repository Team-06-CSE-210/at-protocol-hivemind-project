import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { l } from "@atproto/lex";
import {
	LocalSimGateway,
	LocalSimSpaceAuthority,
} from "../../../core/protocol/communication/in_memory/at_gateway_localsim.js";
import { AtProtocolNetwork } from "../../../core/protocol/communication/in_memory/at_protocol_network.js";
import * as hivemind from "../../../core/protocol/generated/com/hivemind-network.js";
import {
	type AtprotoGateway,
	type RecordChange,
	SpaceAccessDeniedError,
	SpaceAlreadyExistsError,
	type SpaceAuthority,
	type SpacePolicy,
} from "../../../core/protocol/interfaces/internal/atproto_gateway.js";
import type {
	Assignment,
	AtUri,
	Did,
	Dispatch,
	TypedObject,
} from "../../../core/protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../../../core/protocol/protocol_config/coordinator_service.js";
import {
	createTaskId,
	feedSpaceRef,
	INTAKE_SPACE_KEY,
	offerIntakeSpaceRef,
	requestIntakeSpaceRef,
	SPACE_TYPES,
	taskSpaceRef,
} from "../../../core/protocol/protocol_config/space_definition.js";
import { AtprotoSpaces } from "../../../services/space_service/atproto_spaces.js";
import {
	DOWNTOWN_FEED,
	COORDINATOR as FEED_COORDINATOR,
	FEED_OWNER,
	RIDER as FEED_RIDER,
	rideOffer,
	rideRequest,
	TAXI_ONE,
	taskIdFor,
} from "../../coordinator/fixtures.js";
import { eventually } from "../../gateway/gateway_contract.js";
import { createOfferRoutingWorld } from "../../hivemind_sdk/offer_routing_world.js";
import { loadSpacePolicies } from "./space_policies.js";

// AtprotoSpaces on the in-memory network: task spaces (S6), the request intake (S1), the offer
// intake (S2) and feed spaces (S3). How the coordinator uses them is tested in
// tests/coordinator/runtime/ (task_runner, offer_routing); both intakes and feed spaces on a real
// PDS, with the coordinator's own access check, in tests/coordinator/published_identity.test.ts.

const COORDINATOR = "did:example:coordinator" as Did;
const RIDER = "did:example:rider" as Did;
const TAXI = "did:example:taxi" as Did;
const REQUEST = hivemind.requester.request.$nsid;

// The coordinator's gateway and space authority, a rider and a taxi on one in-memory network
function taskSpaceWorld() {
	const network = new AtProtocolNetwork();
	return {
		network,
		gateway: new LocalSimGateway(network, COORDINATOR),
		authority: new LocalSimSpaceAuthority(network, COORDINATOR),
		rider: new LocalSimGateway(network, RIDER),
		taxi: new LocalSimGateway(network, TAXI),
	};
}

// A ride request for a new task, typed as a record for putSpaceRecord
const requestRecord = () =>
	l.asUnknown$TypedObject(rideRequest(createTaskId()));

// Deliveries are queued as microtasks, so one timer turn is enough to settle
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

// A coordinator with AtprotoSpaces, and a rider and a taxi. As the managing app, the coordinator
// lets the rider (an active requester) write to its request intake and nobody else in.
async function requestIntakeWorld() {
	const network = new AtProtocolNetwork();
	network.registerService(coordinatorServiceId(COORDINATOR), {
		checkUserAccess: async (_space, user, access) =>
			user === RIDER && access === "write",
	});
	const gateway = new LocalSimGateway(network, COORDINATOR);
	const authority = new LocalSimSpaceAuthority(network, COORDINATOR);
	const spaces = new AtprotoSpaces(
		{ coordinator: COORDINATOR, gateway, authority },
		await loadSpacePolicies(COORDINATOR),
	);
	return {
		network,
		authority,
		spaces,
		intake: requestIntakeSpaceRef(COORDINATOR),
		rider: new LocalSimGateway(network, RIDER),
		taxi: new LocalSimGateway(network, TAXI),
	};
}

// Follows the request intake and collects what arrives
async function watch(spaces: AtprotoSpaces) {
	const changes: RecordChange[] = [];
	const stop = await spaces.watchRequestIntake((change) =>
		changes.push(change),
	);
	return { changes, stop };
}

describe("AtprotoSpaces: task spaces", () => {
	test("creating the same task space twice preserves requester access", async () => {
		const world = taskSpaceWorld();
		const { authority, gateway } = world;
		const spaces = new AtprotoSpaces(
			{ coordinator: COORDINATOR, gateway, authority },
			await loadSpacePolicies(COORDINATOR),
		);

		const taskId = "3m5abcde23456";
		const space = await spaces.createTaskSpace(taskId, world.rider.did);
		// Simulate the coordinator retrying after the first call succeeded
		// The second call should return the same space and preserve rider access
		const retriedSpace = await spaces.createTaskSpace(taskId, world.rider.did);

		assert.equal(retriedSpace, space);

		// A successful subscription is enough to check read access here
		const stopWatching = await world.rider.watchSpace(space, () => {});
		stopWatching();

		await assert.rejects(
			world.taxi.watchSpace(space, () => {}),
			SpaceAccessDeniedError,
		);
	});
	test("rider sees the latest state and only the assigned taxi can read the assignment", async () => {
		const world = taskSpaceWorld();
		const { network } = world;
		const { authority, gateway } = world;
		const spaces = new AtprotoSpaces(
			{ coordinator: COORDINATOR, gateway, authority },
			await loadSpacePolicies(COORDINATOR),
		);

		const taskId = "3m5abcde23456";
		const space = await spaces.createTaskSpace(taskId, world.rider.did);
		const otherTaxi = new LocalSimGateway(network, "did:example:other-taxi");
		const request = rideRequest(taskId);
		const offer = rideOffer(taskId, 120);
		assert.ok(offer.payload);

		await spaces.writeTaskState(taskId, {
			$type: "com.hivemind-network.coordinator.taskState",
			phase: "collecting",
			updatedAt: request.createdAt,
		});

		const assignment: Assignment = {
			$type: "com.hivemind-network.coordinator.assignment",
			taskId,
			agent: world.taxi.did,
			requester: world.rider.did,
			request: request.payload,
			terms: offer.payload,
			issuedAt: offer.createdAt,
			// These fixture bytes let us check that the attestation survives the
			// write and read. Signature verification is outside this test's scope
			attestation: {
				keyId: `${gateway.did}#hivemind_attestation`,
				signature: new Uint8Array([9, 8, 7]),
			},
		};
		await spaces.assign(taskId, assignment);

		const latestState = {
			$type: "com.hivemind-network.coordinator.taskState",
			phase: "assigned",
			assignedAgent: world.taxi.did,
			updatedAt: offer.createdAt,
		} as const;
		await spaces.writeTaskState(taskId, latestState);

		// Subscribe after both state writes. A rider who joins late should see
		// only "assigned" at "self", and the assigned taxi should receive the
		// assignment that was already published
		const riderStates: unknown[] = [];
		const taxiAssignments: unknown[] = [];
		const stopRider = await world.rider.watchSpace(space, (change) => {
			if (change.collection === latestState.$type && change.rkey === "self") {
				riderStates.push(change.record);
			}
		});
		const stopTaxi = await world.taxi.watchSpace(space, (change) => {
			if (change.collection === assignment.$type && change.rkey === "self") {
				taxiAssignments.push(change.record);
			}
		});

		try {
			await eventually(() => {
				assert.deepEqual(riderStates, [latestState]);
				assert.deepEqual(taxiAssignments, [assignment]);
			});
			await assert.rejects(
				// Check that assigning one taxi leaves the space closed to other taxis
				otherTaxi.watchSpace(space, () => {}),
				SpaceAccessDeniedError,
			);
		} finally {
			stopRider();
			stopTaxi();
		}
	});
});

describe("AtprotoSpaces: offer intake", () => {
	test("offer inbox setup is repeatable and watches replay, updates and deletions of offers only", async (t) => {
		const world = await createOfferRoutingWorld();
		// The world set up the intakes once; a restart sets them up again
		await world.spaces.setUpIntakes();
		const offer = rideOffer(world.dispatch.taskId, 180);
		const collection = hivemind.agent.offer.$nsid;
		await world.taxi.putSpaceRecord(
			world.intake,
			collection,
			"3m5abcde23456",
			l.asUnknown$TypedObject(offer),
		);
		const changes: RecordChange[] = [];
		const stop = await world.spaces.watchOfferIntake((change) => {
			changes.push(change);
		});
		t.after(stop);
		await eventually(() => assert.equal(changes.length, 1));
		assert.equal(changes[0].action, "create");
		await world.taxi.putSpaceRecord(
			world.intake,
			collection,
			"3m5abcde23456",
			l.asUnknown$TypedObject({ ...offer, decision: "decline" }),
		);
		await world.taxi.deleteSpaceRecord(
			world.intake,
			collection,
			"3m5abcde23456",
		);
		await world.taxi.putSpaceRecord(
			world.intake,
			"com.example.unrelated",
			"unrelated",
			l.asUnknown$TypedObject({ $type: "com.example.unrelated" }),
		);
		await eventually(() =>
			assert.deepEqual(
				changes.map((change) => change.action),
				["create", "update", "delete"],
			),
		);
		stop();
		await world.taxi.putSpaceRecord(
			world.intake,
			collection,
			"3m5abcde23456",
			l.asUnknown$TypedObject(offer),
		);
		// A timer turn flushes the local network's queued deliveries
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(changes.length, 3);
	});
});

// A coordinator with AtprotoSpaces, and a rider and a taxi. As the managing app, the coordinator
// lets the taxi (an active agent) write to its offer intake and nobody else in.
async function offerIntakeWorld() {
	const network = new AtProtocolNetwork();
	network.registerService(coordinatorServiceId(COORDINATOR), {
		checkUserAccess: async (_space, user, access) =>
			user === TAXI && access === "write",
	});
	const gateway = new LocalSimGateway(network, COORDINATOR);
	const authority = new LocalSimSpaceAuthority(network, COORDINATOR);
	const spaces = new AtprotoSpaces(
		{ coordinator: COORDINATOR, gateway, authority },
		await loadSpacePolicies(COORDINATOR),
	);
	await spaces.setUpIntakes();
	return {
		network,
		spaces,
		intake: offerIntakeSpaceRef(COORDINATOR),
		rider: new LocalSimGateway(network, RIDER),
		taxi: new LocalSimGateway(network, TAXI),
	};
}

const OFFER = hivemind.agent.offer.$nsid;

// An offer for a new task, typed as a record for putSpaceRecord
const offerRecord = () =>
	l.asUnknown$TypedObject(rideOffer(createTaskId(), 120));

// Follows the offer intake and collects what arrives
async function watchOffers(spaces: AtprotoSpaces) {
	const changes: RecordChange[] = [];
	const stop = await spaces.watchOfferIntake((change) => changes.push(change));
	return { changes, stop };
}

describe("AtprotoSpaces: offer intake access", () => {
	test("an offer written by an active agent after the watch started arrives as a RecordChange", async () => {
		const { spaces, intake, taxi } = await offerIntakeWorld();
		const { changes, stop } = await watchOffers(spaces);

		const offer = offerRecord();
		await taxi.putSpaceRecord(intake, OFFER, "o1", offer);
		await settle();
		stop();

		assert.equal(changes.length, 1);
		const [change] = changes;
		assert.equal(change.action, "create");
		assert.equal(change.space, intake);
		assert.equal(change.author, TAXI);
		assert.equal(change.collection, OFFER);
		assert.equal(change.rkey, "o1");
		assert.deepEqual(change.record, offer);
	});

	test("an offer from someone the coordinator does not admit stays hidden", async () => {
		const { network, spaces, intake, rider } = await offerIntakeWorld();
		const { changes, stop } = await watchOffers(spaces);

		await rider.putSpaceRecord(intake, OFFER, "o1", offerRecord());
		await settle();
		stop();

		assert.deepEqual(changes, []);
		assert.equal(network.hiddenWrites.length, 1);
		assert.equal(network.hiddenWrites[0].author, RIDER);
	});

	test("only the coordinator can read the offer intake", async () => {
		const { intake, rider, taxi } = await offerIntakeWorld();

		await assert.rejects(
			rider.watchSpace(intake, () => {}),
			SpaceAccessDeniedError,
		);
		// Agents write offers but cannot read each other's
		await assert.rejects(
			taxi.watchSpace(intake, () => {}),
			SpaceAccessDeniedError,
		);
	});

	test("changes from another space are not passed on", async () => {
		// A gateway whose subscription also delivers offers from other spaces
		const intake = offerIntakeSpaceRef(COORDINATOR);
		const gateway = {
			did: COORDINATOR,
			watchSpace: async (
				_space: string,
				onChange: (change: RecordChange) => void,
			) => {
				const base = {
					action: "create",
					author: TAXI,
					collection: OFFER,
					record: offerRecord(),
				} as const;
				onChange({
					...base,
					rkey: "elsewhere",
					space: taskSpaceRef(COORDINATOR, createTaskId()),
				});
				onChange({
					...base,
					rkey: "request-inbox",
					space: requestIntakeSpaceRef(COORDINATOR),
				});
				onChange({ ...base, rkey: "here", space: intake });
				return () => {};
			},
		} as unknown as AtprotoGateway;
		const spaces = new AtprotoSpaces(
			{ coordinator: COORDINATOR, gateway, authority: {} as SpaceAuthority },
			await loadSpacePolicies(COORDINATOR),
		);

		const { changes, stop } = await watchOffers(spaces);
		stop();
		assert.deepEqual(
			changes.map((change) => change.rkey),
			["here"],
		);
	});
});

describe("AtprotoSpaces: request intake", () => {
	test("a request written by an active requester arrives as a RecordChange", async () => {
		const { spaces, intake, rider } = await requestIntakeWorld();
		await spaces.setUpIntakes();
		const { changes, stop } = await watch(spaces);

		const request = requestRecord();
		await rider.putSpaceRecord(intake, REQUEST, "r1", request);
		await settle();
		stop();

		assert.equal(changes.length, 1);
		const [change] = changes;
		assert.equal(change.action, "create");
		assert.equal(change.space, intake);
		assert.equal(change.author, RIDER);
		assert.equal(change.collection, REQUEST);
		assert.equal(change.rkey, "r1");
		assert.deepEqual(change.record, request);
	});

	test("requests written before the watch started are replayed", async () => {
		const { spaces, intake, rider } = await requestIntakeWorld();
		await spaces.setUpIntakes();
		await rider.putSpaceRecord(intake, REQUEST, "r1", requestRecord());

		const { changes, stop } = await watch(spaces);
		await settle();
		stop();

		assert.deepEqual(
			changes.map(({ author, rkey }) => `${author} ${rkey}`),
			[`${RIDER} r1`],
		);
	});

	test("calling setUpIntakes twice does not fail and keeps the requests", async () => {
		const { spaces, intake, rider } = await requestIntakeWorld();
		await spaces.setUpIntakes();
		await rider.putSpaceRecord(intake, REQUEST, "r1", requestRecord());

		// The coordinator repeats setup after a restart
		await spaces.setUpIntakes();

		const { changes, stop } = await watch(spaces);
		await settle();
		stop();
		assert.equal(changes.length, 1);
	});

	test("a deleted request arrives as a delete without a record", async () => {
		const { spaces, intake, rider } = await requestIntakeWorld();
		await spaces.setUpIntakes();
		const { changes, stop } = await watch(spaces);

		await rider.putSpaceRecord(intake, REQUEST, "r1", requestRecord());
		await rider.deleteSpaceRecord(intake, REQUEST, "r1");
		await settle();
		stop();

		assert.deepEqual(
			changes.map((change) => change.action),
			["create", "delete"],
		);
		assert.equal(changes[1].record, undefined);
		assert.equal(changes[1].rkey, "r1");
	});

	test("records of other collections in the intake are not passed on", async () => {
		const { spaces, intake, rider } = await requestIntakeWorld();
		await spaces.setUpIntakes();
		const { changes, stop } = await watch(spaces);

		// Access is per space, so the PDS lets the rider write any collection here
		const other = "com.hivemind-network.test.record";
		await rider.putSpaceRecord(intake, other, "x1", {
			$type: other,
		} as unknown as TypedObject);
		await rider.putSpaceRecord(intake, REQUEST, "r1", requestRecord());
		await settle();
		stop();

		assert.deepEqual(
			changes.map((change) => change.collection),
			[REQUEST],
		);
	});

	test("a request from someone the coordinator does not admit stays hidden", async () => {
		const { network, spaces, intake, taxi } = await requestIntakeWorld();
		await spaces.setUpIntakes();
		const { changes, stop } = await watch(spaces);

		await taxi.putSpaceRecord(intake, REQUEST, "t1", requestRecord());
		await settle();
		stop();

		assert.deepEqual(changes, []);
		assert.equal(network.hiddenWrites.length, 1);
		assert.equal(network.hiddenWrites[0].author, TAXI);
	});

	test("only the coordinator can read the request intake", async () => {
		const { spaces, intake, rider, taxi } = await requestIntakeWorld();
		await spaces.setUpIntakes();

		await assert.rejects(
			rider.watchSpace(intake, () => {}),
			SpaceAccessDeniedError,
		);
		await assert.rejects(
			taxi.watchSpace(intake, () => {}),
			SpaceAccessDeniedError,
		);
	});
});

describe("AtprotoSpaces: setting up the intakes", () => {
	test("setUpIntakes creates both the request intake and the offer intake", async () => {
		const { authority, spaces } = await requestIntakeWorld();
		await spaces.setUpIntakes();

		// Both exist now, so creating either again is refused
		const policies = await loadSpacePolicies(COORDINATOR);
		await assert.rejects(
			authority.createSpace(
				SPACE_TYPES.requestIntake,
				INTAKE_SPACE_KEY,
				policies.requestIntake,
			),
			SpaceAlreadyExistsError,
		);
		await assert.rejects(
			authority.createSpace(
				SPACE_TYPES.offerIntake,
				INTAKE_SPACE_KEY,
				policies.offerIntake,
			),
			SpaceAlreadyExistsError,
		);
	});

	test("setUpIntakes still creates the offer intake when only the request intake exists", async () => {
		const { authority, spaces } = await requestIntakeWorld();
		const policies = await loadSpacePolicies(COORDINATOR);
		// A run that stopped after the first intake
		await authority.createSpace(
			SPACE_TYPES.requestIntake,
			INTAKE_SPACE_KEY,
			policies.requestIntake,
		);

		await spaces.setUpIntakes();
		await assert.rejects(
			authority.createSpace(
				SPACE_TYPES.offerIntake,
				INTAKE_SPACE_KEY,
				policies.offerIntake,
			),
			SpaceAlreadyExistsError,
		);
	});

	test("other errors from the authority are not swallowed", async () => {
		const failing = new Error("PDS unavailable");
		const authority = {
			createSpace: async () => {
				throw failing;
			},
		} as unknown as SpaceAuthority;
		const gateway = { did: COORDINATOR } as unknown as AtprotoGateway;
		const spaces = new AtprotoSpaces(
			{ coordinator: COORDINATOR, gateway, authority },
			await loadSpacePolicies(COORDINATOR),
		);
		await assert.rejects(spaces.setUpIntakes(), failing);
	});
});

// A coordinator with AtprotoSpaces and one declared feed. As the managing app, the coordinator lets
// the taxi (an eligible agent) read feed spaces and nobody else in.
async function feedSpaceWorld() {
	const network = new AtProtocolNetwork();
	network.registerService(coordinatorServiceId(COORDINATOR), {
		checkUserAccess: async (space, user, access) =>
			space.includes(SPACE_TYPES.feed) && user === TAXI && access === "read",
	});
	const gateway = new LocalSimGateway(network, COORDINATOR);
	const spaces = new AtprotoSpaces(
		{
			coordinator: COORDINATOR,
			gateway,
			authority: new LocalSimSpaceAuthority(network, COORDINATOR),
		},
		await loadSpacePolicies(COORDINATOR),
	);
	const feed =
		"at://did:example:feedowner/com.hivemind-network.feed.declaration/downtown" as AtUri;
	const taskId = createTaskId();
	const dispatch: Dispatch = {
		$type: hivemind.coordinator.dispatch.$nsid,
		taskId,
		payload: rideRequest(taskId).payload,
		respondBy: l.toDatetimeString(new Date(Date.now() + 30_000)),
		createdAt: l.toDatetimeString(new Date()),
	};
	return {
		spaces,
		feed,
		dispatch,
		rider: new LocalSimGateway(network, RIDER),
		taxi: new LocalSimGateway(network, TAXI),
	};
}

describe("AtprotoSpaces: feed spaces", () => {
	test("a feed's space is created at its address; setting it up again keeps its dispatches", async () => {
		const { spaces, feed, dispatch, taxi } = await feedSpaceWorld();
		const space = await spaces.setUpFeedSpace(feed);
		assert.equal(space, await feedSpaceRef(COORDINATOR, feed));
		await spaces.writeDispatch(feed, dispatch);
		assert.equal(await spaces.setUpFeedSpace(feed), space);

		const changes: RecordChange[] = [];
		const stop = await taxi.watchSpace(space, (change) => changes.push(change));
		stop();
		assert.deepEqual(
			changes.map(({ collection, rkey }) => ({ collection, rkey })),
			[
				{
					collection: hivemind.coordinator.dispatch.$nsid,
					rkey: dispatch.taskId,
				},
			],
		);
	});

	test("an eligible agent reads the dispatch; others are refused", async (t) => {
		const { spaces, feed, dispatch, rider, taxi } = await feedSpaceWorld();
		const space = await spaces.setUpFeedSpace(feed);
		const changes: RecordChange[] = [];
		const stop = await taxi.watchSpace(space, (change) => changes.push(change));
		t.after(stop);
		await spaces.writeDispatch(feed, dispatch);
		// Writing it again (a retry) replaces it
		await spaces.writeDispatch(feed, dispatch);
		await eventually(() =>
			assert.deepEqual(
				changes.map(({ action }) => action),
				["create", "update"],
			),
		);
		assert.equal(changes[0].author, COORDINATOR);
		assert.deepEqual(changes[0].record, dispatch);

		await assert.rejects(
			rider.watchSpace(space, () => {}),
			SpaceAccessDeniedError,
		);
	});

	test("closing a dispatch deletes it; closing again, or one never written, changes nothing", async (t) => {
		const { spaces, feed, dispatch, taxi } = await feedSpaceWorld();
		const space = await spaces.setUpFeedSpace(feed);
		await spaces.writeDispatch(feed, dispatch);
		const changes: RecordChange[] = [];
		const stop = await taxi.watchSpace(space, (change) => changes.push(change));
		t.after(stop);

		await spaces.closeDispatch(feed, dispatch.taskId);
		await spaces.closeDispatch(feed, dispatch.taskId);
		await spaces.closeDispatch(feed, createTaskId());
		await eventually(() =>
			assert.deepEqual(
				changes.map(({ action }) => action),
				["create", "delete"],
			),
		);
		await settle();
		assert.equal(changes.length, 2);
	});
});

describe("AtprotoSpaces: intake policies", () => {
	const gateway = { did: COORDINATOR } as unknown as AtprotoGateway;
	const authority = {} as SpaceAuthority;

	test("a feed policy managed by another app is refused", async () => {
		const policies = await loadSpacePolicies(COORDINATOR);
		const elsewhere = await loadSpacePolicies("did:example:someone-else");
		assert.throws(
			() =>
				new AtprotoSpaces(
					{ coordinator: COORDINATOR, gateway, authority },
					{ ...policies, feed: elsewhere.feed },
				),
			/feed policy/,
		);
	});

	test("an intake policy managed by another app is refused", async () => {
		const policies = await loadSpacePolicies("did:example:someone-else");
		assert.throws(
			() =>
				new AtprotoSpaces(
					{ coordinator: COORDINATOR, gateway, authority },
					policies,
				),
			/request intake policy/,
		);
	});

	test("an intake policy whose {coordinator} was never filled in is refused", async () => {
		const policies = await loadSpacePolicies(COORDINATOR);
		const unfilled = {
			...policies.offerIntake,
			managingApp: "{coordinator}#hivemind_coordinator",
		} as SpacePolicy;
		assert.throws(
			() =>
				new AtprotoSpaces(
					{ coordinator: COORDINATOR, gateway, authority },
					{ ...policies, offerIntake: unfilled },
				),
			/offer intake policy/,
		);
	});

	test("a feed policy managed by another app is refused", async () => {
		const policies = await loadSpacePolicies(COORDINATOR);
		const elsewhere = await loadSpacePolicies("did:example:someone-else");
		assert.throws(
			() =>
				new AtprotoSpaces(
					{ coordinator: COORDINATOR, gateway, authority },
					{ ...policies, feed: elsewhere.feed },
				),
			/feed policy/,
		);
	});

	test("an intake policy that is not a managed-space policy is refused", async () => {
		const policies = await loadSpacePolicies(COORDINATOR);
		const memberspace = {
			$type: "com.atproto.memberspace.policy",
		} as unknown as SpacePolicy;
		assert.throws(
			() =>
				new AtprotoSpaces(
					{ coordinator: COORDINATOR, gateway, authority },
					{ ...policies, requestIntake: memberspace },
				),
			/request intake policy/,
		);
	});
});

describe("AtprotoSpaces: context", () => {
	test("a gateway acting as another DID than the coordinator is refused", async () => {
		const gateway = { did: RIDER } as unknown as AtprotoGateway;
		assert.throws(
			() =>
				new AtprotoSpaces(
					{
						coordinator: COORDINATOR,
						gateway,
						authority: {} as SpaceAuthority,
					},
					{} as never,
				),
			/not as the coordinator/,
		);
	});
});

describe("AtprotoSpaces: watching the request intake", () => {
	test("changes from another space are not passed on", async () => {
		// A gateway whose subscription also delivers a change from a task space
		const intake = requestIntakeSpaceRef(COORDINATOR);
		const gateway = {
			did: COORDINATOR,
			watchSpace: async (
				_space: string,
				onChange: (change: RecordChange) => void,
			) => {
				const base = {
					action: "create",
					author: RIDER,
					collection: REQUEST,
					record: requestRecord(),
				} as const;
				onChange({
					...base,
					rkey: "elsewhere",
					space: taskSpaceRef(COORDINATOR, createTaskId()),
				});
				onChange({
					...base,
					rkey: "offer-inbox",
					space: offerIntakeSpaceRef(COORDINATOR),
				});
				onChange({ ...base, rkey: "here", space: intake });
				return () => {};
			},
		} as unknown as AtprotoGateway;
		const spaces = new AtprotoSpaces(
			{ coordinator: COORDINATOR, gateway, authority: {} as SpaceAuthority },
			await loadSpacePolicies(COORDINATOR),
		);

		const { changes, stop } = await watch(spaces);
		stop();
		assert.deepEqual(
			changes.map((change) => change.rkey),
			["here"],
		);
	});
});

// The offer-routing world: AtprotoSpaces with the coordinator's real access checks, the downtown
// feed indexed and its space set up, and TAXI_ONE as an eligible agent for it. The rider is
// registered but is no agent, so the feed is closed to it.
async function feedWorld() {
	const world = await createOfferRoutingWorld();
	const changes: RecordChange[] = [];
	const stop = await world.taxi.watchSpace(world.feed, (change) =>
		changes.push(change),
	);
	return {
		...world,
		rider: new LocalSimGateway(world.network, FEED_RIDER),
		changes,
		stop,
	};
}

const DISPATCH = hivemind.coordinator.dispatch.$nsid;

describe("AtprotoSpaces: feed spaces", () => {
	test("setting up a feed space returns the address agents compute, and repeating it keeps the dispatches", async () => {
		const world = await feedWorld();
		await world.publish();

		// The world set the feed space up once; the indexer repeats it for every feed it indexes
		const space = await world.spaces.setUpFeedSpace(DOWNTOWN_FEED);
		await settle();
		world.stop();

		assert.equal(space, await feedSpaceRef(FEED_COORDINATOR, DOWNTOWN_FEED));
		assert.equal(space, world.feed);
		assert.deepEqual(
			world.changes.map(({ action, rkey }) => `${action} ${rkey}`),
			[`create ${world.dispatch.taskId}`],
		);
	});

	test("an eligible agent reads the dispatch; the rider cannot follow the feed", async () => {
		const world = await feedWorld();
		await world.publish();
		await settle();
		world.stop();

		assert.equal(world.changes.length, 1);
		const [change] = world.changes;
		assert.equal(change.action, "create");
		assert.equal(change.space, world.feed);
		assert.equal(change.author, FEED_COORDINATOR);
		assert.equal(change.collection, DISPATCH);
		assert.equal(change.rkey, world.dispatch.taskId);
		assert.deepEqual(
			hivemind.coordinator.dispatch.main.parse(change.record),
			world.dispatch,
		);
		await assert.rejects(
			world.rider.watchSpace(world.feed, () => {}),
			SpaceAccessDeniedError,
		);
	});

	test("writing a dispatch again replaces it under the task ID", async () => {
		const world = await feedWorld();
		await world.publish();
		await world.publish();
		const later: Dispatch = {
			...world.dispatch,
			respondBy: l.toDatetimeString(new Date("2026-11-19T12:01:00.000Z")),
		};
		await world.publish(later);
		await settle();
		world.stop();

		assert.deepEqual(
			world.changes.map(({ action, rkey }) => `${action} ${rkey}`),
			[
				`create ${world.dispatch.taskId}`,
				`update ${world.dispatch.taskId}`,
				`update ${world.dispatch.taskId}`,
			],
		);
		assert.equal(
			hivemind.coordinator.dispatch.main.parse(world.changes[2].record)
				.respondBy,
			later.respondBy,
		);
	});

	test("closeDispatch removes the dispatch, and closing it again or closing one never written changes nothing", async () => {
		const world = await feedWorld();
		await world.publish();
		await world.spaces.closeDispatch(DOWNTOWN_FEED, world.dispatch.taskId);
		await world.spaces.closeDispatch(DOWNTOWN_FEED, world.dispatch.taskId);
		await world.spaces.closeDispatch(DOWNTOWN_FEED, taskIdFor("neverwritten"));
		await settle();
		world.stop();

		assert.deepEqual(
			world.changes.map(({ action, rkey }) => `${action} ${rkey}`),
			[`create ${world.dispatch.taskId}`, `delete ${world.dispatch.taskId}`],
		);
		assert.equal(world.changes[1].record, undefined);
	});

	test("a dispatch written by an agent stays hidden", async () => {
		const world = await feedWorld();
		await world.taxi.putSpaceRecord(
			world.feed,
			DISPATCH,
			world.dispatch.taskId,
			l.asUnknown$TypedObject(world.dispatch),
		);
		await settle();
		world.stop();

		assert.deepEqual(world.changes, []);
		assert.ok(
			world.network.hiddenWrites.some(
				({ author, space }) => author === TAXI_ONE && space === world.feed,
			),
		);
	});

	test("the space of a feed the coordinator has not indexed lets no agent in", async () => {
		const world = await feedWorld();
		world.stop();
		const unknown: AtUri = `at://${FEED_OWNER}/com.hivemind-network.feed.declaration/unknown`;

		const space = await world.spaces.setUpFeedSpace(unknown);

		assert.equal(space, await feedSpaceRef(FEED_COORDINATOR, unknown));
		await assert.rejects(
			world.taxi.watchSpace(space, () => {}),
			SpaceAccessDeniedError,
		);
	});
});
