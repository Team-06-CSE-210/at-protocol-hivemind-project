import assert from "node:assert/strict";
import { createServer } from "node:net";
import { after, before, describe, test } from "node:test";
import { AtpAgent } from "@atproto/api";
import { P256Keypair } from "@atproto/crypto";
import { l } from "@atproto/lex";
import { LOCAL_IDENTITY_CONFIG } from "../../core/coordinator/config/identity_config.js";
import { LOCAL_RUNTIME_CONFIG } from "../../core/coordinator/config/runtime_config.js";
import {
	type CoordinatorConfigs,
	LOCAL_COORDINATOR_CONFIGS,
	type NetworkCoordinator,
	startNetworkCoordinator,
} from "../../core/coordinator/main.js";
import {
	type LocalHivemindPds,
	startLocalHivemindPds,
} from "../../core/hivemind_pds/start_local.js";
import { PdsGateway } from "../../core/protocol/communication/network/at_gateway_pds.js";
import { identityResolverFor } from "../../core/protocol/communication/network/identity_resolver.js";
import { SpaceAccessDeniedError } from "../../core/protocol/interfaces/internal/atproto_gateway.js";
import { taskSpaceRef } from "../../core/protocol/protocol_config/space_definition.js";
import { DEFAULT_DEMO_CONFIG } from "../../demo/autonomous_taxi/config/demo_config.js";
import { connectToPds } from "../../demo/autonomous_taxi/demo_connection.js";
import { submitRequest } from "../../hivemind_sdk/hivemind_requester.js";
import {
	expectedCalls,
	milestonesOf,
	runScenarioRide,
} from "../applications/autonomous_taxi/scenario_ride.js";

// T1 (#42): the release's acceptance check. One ride from request to completed on a real PDS and
// PLC directory (@atproto/dev-env, frozen Spaces public beta) with every real part: the coordinator as
// main.js runs it (startNetworkCoordinator: its services, the XRPC server the PDS asks, the
// identity check), and the demo's participants with the SDK clients and TaxiBehavior through
// PdsGateway, onboarded as npm run demo -- --network local does. Both follow their spaces by push
// (ADR-016), as on the local network. About half a minute.

const COORDINATOR_PASSWORD = "coordinator-password";
const DEMO_PASSWORD = "demo-password";
// Fast polling keeps the test short where something still polls: the stranger's gateway, and the
// waits between tries; the coordinator's default is 2 s, the demo's 1 s
const POLL_INTERVAL_MS = 100;

// A free port for the coordinator's XRPC server; its URL goes into the DID document first
async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, resolve));
	const address = server.address();
	await new Promise((resolve) => server.close(resolve));
	assert.ok(typeof address === "object" && address !== null);
	return address.port;
}

describe("one ride on the local network", () => {
	let local: LocalHivemindPds;
	let coordinator: NetworkCoordinator;
	let configs: CoordinatorConfigs;

	before(async () => {
		// 1. PDS, PLC directory and the coordinator's account with its published DID entries
		const keypair = await P256Keypair.create({ exportable: true });
		local = await startLocalHivemindPds(COORDINATOR_PASSWORD);
		const port = await freePort();
		const serviceUrl = `http://localhost:${port}`;
		await local.publishCoordinatorIdentity(keypair.did(), serviceUrl);

		// 2. The coordinator as main.js --local runs it, pointed at this PDS's ports
		configs = {
			...LOCAL_COORDINATOR_CONFIGS,
			identity: {
				...LOCAL_IDENTITY_CONFIG,
				pdsUrl: local.pdsUrl,
				plcUrl: local.plcUrl,
				serviceUrl,
			},
			runtime: {
				...LOCAL_RUNTIME_CONFIG,
				firehoseUrl: local.pdsUrl.replace(/^http/, "ws"),
				xrpcPort: port,
				spacePollIntervalMs: POLL_INTERVAL_MS,
			},
		};
		coordinator = await startNetworkCoordinator(configs, {
			accountPassword: COORDINATOR_PASSWORD,
			attestationKeyHex: Buffer.from(await keypair.export()).toString("hex"),
		});
	});

	after(async () => {
		await coordinator?.stop();
		await local?.close();
	});

	test("auto mode: request, collecting, assigned, completed, with the assignment verified by the taxi", async (t) => {
		const ride = await runScenarioRide(
			t,
			(hooks) =>
				connectToPds(
					{
						configs,
						handleDomain: "test",
						spaceNotifyUrl: "http://localhost:{port}",
					},
					{
						...DEFAULT_DEMO_CONFIG,
						spaceNotifyPort: 0,
						pdsPollIntervalMs: POLL_INTERVAL_MS,
						networkRetryMs: POLL_INTERVAL_MS,
					},
					hooks,
					{
						HIVEMIND_DEMO_PASSWORD: DEMO_PASSWORD,
						HIVEMIND_ACCOUNT_PASSWORD: COORDINATOR_PASSWORD,
					},
				),
			{ timeScale: 10_000, tickMs: 5 },
		);

		// Onboarding: no payment service, so the operator is active at once (paymentRequired)
		assert.deepEqual(
			ride.calls.map(({ summary }) => summary),
			expectedCalls(ride, { paymentFirst: false }),
		);

		// A taxi of the fleet carried it out: it acts only on an assignment whose attestation
		// verifies against the key the coordinator published in its did:plc
		assert.ok(ride.taxis.includes(ride.completed.assignedAgent as never));
		assert.equal(ride.progress[0], "accepted");
		assert.equal(ride.progress.at(-1), "completed");
		assert.deepEqual(ride.errors, []);

		// The observer, reading as the coordinator, saw every step and no broken rule
		assert.deepEqual(
			ride.log.filter((entry) => entry.type === "anomaly"),
			[],
		);
		assert.deepEqual(milestonesOf(ride), [
			"requested",
			"dispatched",
			"firstAnswer",
			"collected",
			"assigned",
			"ended",
		]);
	});

	test("an unregistered requester's request never reaches the coordinator", async () => {
		// An account on the PDS that never registered with the coordinator
		const agent = new AtpAgent({ service: local.pdsUrl });
		await agent.createAccount({
			handle: "stranger.test",
			email: "stranger@example.com",
			password: DEMO_PASSWORD,
		});
		const gateway = new PdsGateway({
			agent,
			didResolver: identityResolverFor(local.plcUrl),
			pollIntervalMs: POLL_INTERVAL_MS,
		});

		// Its request goes to the PDS, which asks the coordinator and hides it
		const { taskId } = await submitRequest(
			{ gateway, coordinator: coordinator.did },
			l.asUnknown$TypedObject({
				$type: "com.hivemind-network.mobility.ride#request",
				pickup: { latE7: 327_480_000, lonE7: -1_171_640_000 },
				dropoff: { latE7: 327_980_000, lonE7: -1_172_400_000 },
				passengers: 1,
			}),
		);

		// Ten of the coordinator's polls later there is still no task space for it
		await new Promise((resolve) => setTimeout(resolve, 10 * POLL_INTERVAL_MS));
		await assert.rejects(
			gateway.watchSpace(taskSpaceRef(coordinator.did, taskId), () => {}),
			SpaceAccessDeniedError,
		);
	});
});
