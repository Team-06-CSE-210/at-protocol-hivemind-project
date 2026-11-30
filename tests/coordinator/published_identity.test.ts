import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { AtpAgent } from "@atproto/api";
import { P256Keypair } from "@atproto/crypto";
import { IdResolver } from "@atproto/identity";
import { l } from "@atproto/lex";
import {
	identityProblems,
	UnpublishedIdentityError,
} from "../../core/coordinator/authentication/did_document.js";
import type { IdentityConfig } from "../../core/coordinator/config/identity_config.js";
import { createMemoryStores } from "../../core/coordinator/data/memory_stores.js";
import { systemClock } from "../../core/coordinator/library/clock.js";
import {
	type CoordinatorConfigs,
	DEFAULT_COORDINATOR_CONFIGS,
	main,
} from "../../core/coordinator/main.js";
import { CoordinatorApiHandlers } from "../../core/coordinator/runtime/api_handlers.js";
import { PublicIndexer } from "../../core/coordinator/runtime/public_indexer.js";
import {
	type RunningXrpcServer,
	startXrpcServer,
} from "../../core/coordinator/runtime/xrpc_server.js";
import {
	type LocalHivemindPds,
	startLocalHivemindPds,
} from "../../core/hivemind_pds/start_local.js";
import {
	PdsGateway,
	PdsSpaceAuthority,
} from "../../core/protocol/communication/network/at_gateway_pds.js";
import * as hivemind from "../../core/protocol/generated/com/hivemind-network.js";
import {
	type RecordChange,
	SpaceAccessDeniedError,
} from "../../core/protocol/interfaces/internal/atproto_gateway.js";
import type { CoordinatorApi } from "../../core/protocol/interfaces/internal/coordinator_api.js";
import type { CoordinatorStores } from "../../core/protocol/interfaces/internal/stores.js";
import type {
	AtUri,
	Did,
	Dispatch,
	SpaceRef,
} from "../../core/protocol/interfaces/internal/types.js";
import {
	createTaskId,
	offerIntakeSpaceRef,
	requestIntakeSpaceRef,
} from "../../core/protocol/protocol_config/space_definition.js";
import { submitRequest } from "../../hivemind_sdk/hivemind_requester.js";
import { AtprotoSpaces } from "../../services/space_service/atproto_spaces.js";
import { eventually } from "../gateway/gateway_contract.js";
import { loadSpacePolicies } from "../services/space_service/space_policies.js";
import {
	agentProfile,
	created,
	FakeSpaceService,
	feedDeclaration,
	rideOffer,
} from "./fixtures.js";

// The coordinator's DID entries on a real PDS and PLC directory (@atproto/dev-env, frozen Spaces
// alpha): the coordinator refuses to start without them, and with them the PDS reaches the
// coordinator's XRPC server to decide who may use a managed space: requests to the request intake
// (S1), offers to the offer intake (S2) and the dispatches agents read in a feed space (S3).
// About half a minute.

const PASSWORD = "password";
const REGISTER = "com.hivemind-network.coordinator.register";
const REQUEST = "com.hivemind-network.requester.request";
const OFFER = "com.hivemind-network.agent.offer";
const RIDE_PAYLOAD = {
	$type: "com.hivemind-network.mobility.ride#request",
	pickup: { latE7: 328_801_000, lonE7: -1_172_340_000 },
	dropoff: { latE7: 327_157_000, lonE7: -1_171_611_000 },
	passengers: 2,
};
// Polling fast keeps the test short; the default is 2 s
const POLL_INTERVAL_MS = 100;

// The variables main() reads the secrets from; test names, so nothing real is touched
const TEST_ENVIRONMENT = {
	accountPasswordVariable: "HIVEMIND_TEST_ACCOUNT_PASSWORD",
	attestationKeyVariable: "HIVEMIND_TEST_ATTESTATION_KEY",
};

async function attestationKey(): Promise<{ hex: string; didKey: string }> {
	const keypair = await P256Keypair.create({ exportable: true });
	return {
		hex: Buffer.from(await keypair.export()).toString("hex"),
		didKey: keypair.did(),
	};
}

// The production identity config, pointed at the local PDS
function localIdentity(
	local: LocalHivemindPds,
	serviceUrl: string,
): IdentityConfig {
	return {
		...DEFAULT_COORDINATOR_CONFIGS.identity,
		accountIdentifier: "coordinator.test",
		pdsUrl: local.pdsUrl,
		plcUrl: local.plcUrl,
		serviceUrl,
	};
}

async function createAccount(
	local: LocalHivemindPds,
	name: string,
): Promise<AtpAgent> {
	const agent = new AtpAgent({ service: local.pdsUrl });
	await agent.createAccount({
		handle: `${name}.test`,
		email: `${name}@test.invalid`,
		password: PASSWORD,
	});
	return agent;
}

describe("coordinator identity: not yet published", () => {
	let local: LocalHivemindPds;
	let dataFolder: string;

	before(async () => {
		local = await startLocalHivemindPds(PASSWORD);
		dataFolder = mkdtempSync(path.join(tmpdir(), "hivemind-identity-"));
	});

	after(async () => {
		delete process.env[TEST_ENVIRONMENT.accountPasswordVariable];
		delete process.env[TEST_ENVIRONMENT.attestationKeyVariable];
		await local?.close();
		rmSync(dataFolder, { recursive: true, force: true });
	});

	test("the coordinator refuses to start, naming both missing entries", {
		timeout: 60_000,
	}, async () => {
		const key = await attestationKey();
		process.env[TEST_ENVIRONMENT.accountPasswordVariable] = PASSWORD;
		process.env[TEST_ENVIRONMENT.attestationKeyVariable] = key.hex;
		const configs: CoordinatorConfigs = {
			...DEFAULT_COORDINATOR_CONFIGS,
			identity: localIdentity(local, "http://localhost:2590"),
			runtime: { ...DEFAULT_COORDINATOR_CONFIGS.runtime, xrpcPort: 0 },
			data: { databasePath: path.join(dataFolder, "coordinator.sqlite") },
			environment: TEST_ENVIRONMENT,
		};

		await assert.rejects(main(configs), (error) => {
			assert.ok(error instanceof UnpublishedIdentityError);
			assert.equal(error.coordinator, local.coordinatorDid);
			assert.equal(error.problems.length, 2);
			return true;
		});
	});
});

describe("coordinator identity: published with a PLC update", () => {
	let local: LocalHivemindPds;
	let server: RunningXrpcServer;
	let identity: IdentityConfig;
	let attestationDidKey: string;
	let didResolver: IdResolver;
	let intake: SpaceRef;
	let offerIntake: SpaceRef;
	let stores: CoordinatorStores;
	let spaces: AtprotoSpaces;
	// What the coordinator saw in its intakes, and the access decisions it was asked for
	const intakeChanges: RecordChange[] = [];
	const offerChanges: RecordChange[] = [];
	const decisions: Array<{ user: Did; allowed: boolean }> = [];
	const stopWatches: Array<() => void> = [];

	before(async () => {
		local = await startLocalHivemindPds(PASSWORD);
		const coordinator = local.coordinatorDid;
		didResolver = new IdResolver({ plcUrl: local.plcUrl });

		// 1. The coordinator's XRPC server, recording each access decision it makes
		stores = createMemoryStores(coordinator);
		const handlers = new CoordinatorApiHandlers({
			coordinator,
			stores,
			gateway: { getRecord: async () => undefined },
			indexer: new PublicIndexer({
				gateway: { watchPublic: async () => () => {} },
				publicIndex: stores.publicIndex,
				spaces: new FakeSpaceService(),
			}),
			clock: systemClock,
		});
		const api: CoordinatorApi = {
			register: (caller, input) => handlers.register(caller, input),
			setFeedMember: (caller, input) => handlers.setFeedMember(caller, input),
			checkUserAccess: async (space, user, access) => {
				const allowed = await handlers.checkUserAccess(space, user, access);
				decisions.push({ user, allowed });
				return allowed;
			},
		};
		server = await startXrpcServer({
			api,
			coordinator,
			serviceFragment: DEFAULT_COORDINATOR_CONFIGS.identity.serviceFragment,
			resolveSigningKey: (did, forceRefresh) =>
				didResolver.did.resolveAtprotoKey(did, forceRefresh),
			clock: systemClock,
			// Any free port
			port: 0,
		});

		// 2. Its DID entries, pointing at that server
		identity = localIdentity(local, `http://localhost:${server.port}`);
		attestationDidKey = (await attestationKey()).didKey;
		await local.publishCoordinatorIdentity(
			attestationDidKey,
			identity.serviceUrl,
		);

		// 3. Both intakes, set up and watched through AtprotoSpaces as the coordinator does
		spaces = new AtprotoSpaces(
			{
				coordinator,
				gateway: gatewayFor(local.coordinatorAgent),
				authority: new PdsSpaceAuthority(local.coordinatorAgent),
			},
			await loadSpacePolicies(coordinator),
		);
		await spaces.setUpIntakes();
		// The coordinator repeats setup after a restart; the PDS must not reject it
		await spaces.setUpIntakes();
		intake = requestIntakeSpaceRef(coordinator);
		stopWatches.push(
			await spaces.watchRequestIntake((change) => intakeChanges.push(change)),
		);
		offerIntake = offerIntakeSpaceRef(coordinator);
		stopWatches.push(
			await spaces.watchOfferIntake((change) => offerChanges.push(change)),
		);
	});

	after(async () => {
		for (const stop of stopWatches) {
			stop();
		}
		await server?.close();
		await local?.close();
	});

	// Give the coordinator and each requester a Gateway bound to their own account.
	function gatewayFor(agent: AtpAgent): PdsGateway {
		return new PdsGateway({
			agent,
			didResolver,
			firehoseService: local.pdsUrl.replace(/^http/, "ws"),
			pollIntervalMs: POLL_INTERVAL_MS,
			onError: (error) => console.error("Background error:", error),
		});
	}

	test("the PLC directory serves both entries", async () => {
		const published = await didResolver.did.resolve(local.coordinatorDid, true);
		assert.deepEqual(
			identityProblems(published, identity, attestationDidKey),
			[],
		);
	});

	test("a registered requester's SDK submission reaches the request intake", async (context) => {
		// 1. The rider registers, with a service token its PDS issues
		const rider = await createAccount(local, "rider");
		const { data } = await rider.com.atproto.server.getServiceAuth({
			aud: local.coordinatorDid,
			lxm: REGISTER,
		});
		const response = await fetch(
			`http://127.0.0.1:${server.port}/xrpc/${REGISTER}`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${data.token}`,
				},
				body: JSON.stringify({ role: "requester" }),
			},
		);
		assert.equal(response.status, 200);

		// 2. Write through the requester SDK. Only the coordinator's watch confirms delivery.
		const options = { selectionMode: "auto", maxWaitMs: 5_000 } as const;
		const { taskId, requestRkey } = await submitRequest(
			{ gateway: gatewayFor(rider), coordinator: local.coordinatorDid },
			RIDE_PAYLOAD,
			options,
		);
		assert.match(taskId, /^[a-z2-7]{26}$/);
		assert.match(requestRkey, /^[234567abcdefghijklmnopqrstuvwxyz]{13}$/);
		context.diagnostic(
			`[Rider SDK] Write completed ${JSON.stringify({ space: intake, taskId, requestRkey })}`,
		);

		// 3. Compare the actual record received from the PDS with the test's original input.
		await eventually(() => {
			assert.ok(
				decisions.some(
					({ user, allowed }) => user === rider.assertDid && allowed,
				),
			);
			const change = intakeChanges.find(
				(change) =>
					change.author === rider.assertDid && change.rkey === requestRkey,
			);
			assert.ok(
				change?.record,
				"Expected the coordinator to receive the request",
			);
			assert.equal(change.space, intake);
			assert.equal(change.collection, REQUEST);
			const record = hivemind.requester.request.main.parse(change.record);
			assert.equal(record.taskId, taskId);
			assert.deepEqual(record.payload, RIDE_PAYLOAD);
			assert.equal(record.selectionMode, options.selectionMode);
			assert.equal(record.maxWaitMs, options.maxWaitMs);
			context.diagnostic(
				`[Coordinator watch] Received ${JSON.stringify({
					space: change.space,
					author: change.author,
					collection: change.collection,
					requestRkey: change.rkey,
					record,
				})}`,
			);
		});
	});

	test("an unregistered account's SDK submission stays invisible to the request intake", async (context) => {
		const stranger = await createAccount(local, "stranger");
		const { taskId, requestRkey } = await submitRequest(
			{ gateway: gatewayFor(stranger), coordinator: local.coordinatorDid },
			RIDE_PAYLOAD,
		);

		// The PDS asked, the coordinator said no, and the request never shows up in the intake
		await eventually(() => {
			assert.ok(
				decisions.some(
					({ user, allowed }) => user === stranger.assertDid && !allowed,
				),
			);
		});
		await new Promise((resolve) => setTimeout(resolve, 4 * POLL_INTERVAL_MS));
		assert.ok(
			!intakeChanges.some((change) => change.author === stranger.assertDid),
		);
		context.diagnostic(
			`[Coordinator watch] Access denied; no record observed for ${JSON.stringify({ taskId, requestRkey })}`,
		);
	});

	// Agent registration reads the agent's profile from its repository, which this server's stub
	// gateway cannot; the operator and agent registrations go straight into the store instead.
	// What is tested is the PDS asking the coordinator, and the offer reaching its watch.
	async function admitAgent(operator: Did, agent: Did): Promise<void> {
		const registeredAt = l.toDatetimeString(new Date());
		await stores.participants.put({
			subject: operator,
			role: "operator",
			status: "active",
			registeredAt,
		});
		await stores.participants.put({
			subject: agent,
			role: "agent",
			status: "active",
			operator,
			registeredAt,
		});
	}

	test("an active agent's offer reaches the offer intake", async (context) => {
		const operator = await createAccount(local, "offerowner");
		const taxi = await createAccount(local, "offertaxi");
		await admitAgent(operator.assertDid, taxi.assertDid);

		const offer = rideOffer(createTaskId(), 180);
		const rkey = "3m5abcde23456";
		await gatewayFor(taxi).putSpaceRecord(
			offerIntake,
			OFFER,
			rkey,
			l.asUnknown$TypedObject(offer),
		);

		await eventually(() => {
			assert.ok(
				decisions.some(
					({ user, allowed }) => user === taxi.assertDid && allowed,
				),
			);
			const change = offerChanges.find(
				(change) => change.author === taxi.assertDid && change.rkey === rkey,
			);
			assert.ok(
				change?.record,
				"Expected the coordinator to receive the offer",
			);
			assert.equal(change.action, "create");
			assert.equal(change.space, offerIntake);
			assert.equal(change.collection, OFFER);
			const record = hivemind.agent.offer.main.parse(change.record);
			assert.equal(record.taskId, offer.taskId);
			assert.equal(record.decision, "accept");
		});
		context.diagnostic(
			`[Coordinator watch] Received offer ${JSON.stringify({ space: offerIntake, rkey })}`,
		);
	});

	test("an offer from an account that is not an active agent stays invisible", async () => {
		const outsider = await createAccount(local, "offeroutsider");
		await gatewayFor(outsider).putSpaceRecord(
			offerIntake,
			OFFER,
			"3m5abcde23457",
			l.asUnknown$TypedObject(rideOffer(createTaskId(), 180)),
		);

		// The PDS asked, the coordinator said no, and the offer never shows up in the intake
		await eventually(() => {
			assert.ok(
				decisions.some(
					({ user, allowed }) => user === outsider.assertDid && !allowed,
				),
			);
		});
		await new Promise((resolve) => setTimeout(resolve, 4 * POLL_INTERVAL_MS));
		assert.ok(
			!offerChanges.some((change) => change.author === outsider.assertDid),
		);
	});

	test("an eligible agent reads a feed's dispatch until it is closed; others cannot follow the feed", async () => {
		const coordinator = local.coordinatorDid;
		const owner = await createAccount(local, "fleetowner");
		const taxi = await createAccount(local, "taxi");
		const outsider = await createAccount(local, "outsider");

		// 1. The facts the coordinator decides feed access on, put straight into its store: agent
		//    registration reads the agent's profile, which this server's stub gateway cannot
		const registeredAt = l.toDatetimeString(new Date());
		await stores.participants.put({
			subject: owner.assertDid,
			role: "operator",
			status: "active",
			registeredAt,
		});
		await stores.participants.put({
			subject: taxi.assertDid,
			role: "agent",
			status: "active",
			operator: owner.assertDid,
			registeredAt,
		});
		const feed: AtUri = `at://${owner.assertDid}/com.hivemind-network.feed.declaration/downtown`;
		await stores.publicIndex.apply(
			created(owner.assertDid, "downtown", {
				...feedDeclaration(),
				coordinator,
			}),
		);
		await stores.publicIndex.apply(
			created(taxi.assertDid, "self", {
				...agentProfile([feed]),
				operator: owner.assertDid,
			}),
		);

		// 2. The feed space, set up twice as the indexer may, and a dispatch in it
		const space = await spaces.setUpFeedSpace(feed);
		assert.equal(await spaces.setUpFeedSpace(feed), space);
		const now = new Date();
		const dispatch: Dispatch = {
			$type: "com.hivemind-network.coordinator.dispatch",
			taskId: createTaskId(),
			payload: l.asUnknown$TypedObject(RIDE_PAYLOAD),
			respondBy: l.toDatetimeString(new Date(now.getTime() + 30_000)),
			createdAt: l.toDatetimeString(now),
		};
		await spaces.writeDispatch(feed, dispatch);

		// 3. The taxi reads it; the outsider is refused
		const atTaxi: RecordChange[] = [];
		const stop = await gatewayFor(taxi).watchSpace(space, (change) =>
			atTaxi.push(change),
		);
		stopWatches.push(stop);
		await eventually(() => {
			const change = atTaxi.find(
				(change) => change.rkey === dispatch.taskId && change.record,
			);
			assert.ok(change, "Expected the taxi to read the dispatch");
			assert.equal(change.author, coordinator);
			assert.deepEqual(
				hivemind.coordinator.dispatch.main.parse(change.record),
				dispatch,
			);
		});
		await assert.rejects(
			gatewayFor(outsider).watchSpace(space, () => {}),
			SpaceAccessDeniedError,
		);

		// 4. Closing removes it; closing again changes nothing
		await spaces.closeDispatch(feed, dispatch.taskId);
		await spaces.closeDispatch(feed, dispatch.taskId);
		await eventually(() =>
			assert.ok(
				atTaxi.some(
					(change) =>
						change.action === "delete" && change.rkey === dispatch.taskId,
				),
			),
		);
	});
});
