import { setTimeout as sleep } from "node:timers/promises";
import type { DidDocument } from "@atproto/identity";
import { l } from "@atproto/lex";
import { attestationKeyId } from "../../core/coordinator/authentication/did_document.js";
import {
	DEFAULT_COORDINATOR_CONFIGS,
	type InMemoryCoordinator,
	startInMemoryCoordinator,
} from "../../core/coordinator/main.js";
import { LocalSimGateway } from "../../core/protocol/communication/in_memory/at_gateway_localsim.js";
import { AtProtocolNetwork } from "../../core/protocol/communication/in_memory/at_protocol_network.js";
import * as hivemind from "../../core/protocol/generated/com/hivemind-network.js";
import type { ProtocolLogEntry } from "../../core/protocol/interfaces/internal/protocol_log.js";
import type {
	AtUri,
	Did,
	FeedDeclaration,
	GeoPoint,
} from "../../core/protocol/interfaces/internal/types.js";
import { feedSpaceRef } from "../../core/protocol/protocol_config/space_definition.js";
import {
	type AssignmentConfig,
	DEFAULT_ASSIGNMENT_CONFIG,
} from "../../hivemind_sdk/assignment_config.js";
import { DidAttestationVerifier } from "../../hivemind_sdk/attestation_verifier.js";
import { HivemindAgent } from "../../hivemind_sdk/hivemind_agent.js";
import { HivemindOrganization } from "../../hivemind_sdk/hivemind_organization.js";
import { HivemindRequester } from "../../hivemind_sdk/hivemind_requester.js";
import type { DemoConfig } from "./config/demo_config.js";
import type { ProtocolStep } from "./demo_events.js";
import {
	TaxiBehavior,
	type TaxiFleetConfig,
} from "./simulation/taxi_behavior.js";

// The taxi demo's participants on the in-memory network, onboarded in the order of README steps
// 7 to 10: the coordinator, the zone, the operator and its taxis, the rider. Every participant
// has its own account and Gateway and uses the SDK, so the same steps later run on a local PDS by
// swapping the Gateway (AtprotoGateway, ADR-005).
// The coordinator is the real one with the real services (startInMemoryCoordinator in
// core/coordinator/main.ts), with its protocol observer on; each taxi is a HivemindAgent that
// verifies and carries out its assignments (K5). Stand-ins, each to be replaced by its work
// package:
// - the zone owner writes its feed.declaration directly, without an SDK call (K2)
// - the operator's payment is recorded directly (payment service, later)
// Used by: run_demo.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Accounts of the demo. The in-memory network resolves no DID documents, so any DID works.
const COORDINATOR: Did = "did:plc:demo-coordinator";
const ZONE_OWNER: Did = "did:plc:demo-zone-owner";
const OPERATOR: Did = "did:plc:demo-operator";
const RIDER: Did = "did:plc:demo-rider";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Scenario
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// config/scenario.json: the zone the feed owner declares, the operator, and the rider's request
export interface DemoScenario {
	zone: {
		rkey: string;
		declaration: Omit<FeedDeclaration, "$type" | "coordinator" | "createdAt">;
	};
	operator: { displayName: string };
	rider: {
		displayName: string;
		pickup: GeoPoint;
		dropoff: GeoPoint;
		passengers: number;
		selectionMode: "auto" | "choose";
	};
}

// What the demo runner learns from the network while it is set up
export interface DemoNetworkHooks {
	// A taxi moved (TaxiBehavior's onMove)
	onMove(taxi: Did, position: GeoPoint): void;
	// A call to the coordinator; records reach onProtocolLog instead
	onCall(step: Omit<ProtocolStep, "at" | "kind">): void;
	// The coordinator's protocol log, from before the first record is written
	onProtocolLog(entry: ProtocolLogEntry): void;
	// Failures in background work: coordinator and agents
	onError(error: unknown): void;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Network
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface DemoTaxi {
	did: Did;
	displayName: string;
	behavior: TaxiBehavior;
}

export interface DemoNetwork {
	coordinator: InMemoryCoordinator;
	// The zone's feed.declaration, as the coordinator indexed it
	zone: { uri: AtUri; declaration: FeedDeclaration };
	operator: { did: Did; displayName: string };
	taxis: DemoTaxi[];
	rider: { did: Did; displayName: string; client: HivemindRequester };
	// Stop the agents and the coordinator
	stop(): Promise<void>;
}

// Start the coordinator and onboard everyone else. names receives each account's display name.
export async function startDemoNetwork(
	fleet: TaxiFleetConfig,
	scenario: DemoScenario,
	config: DemoConfig,
	names: Map<Did, string>,
	hooks: DemoNetworkHooks,
): Promise<DemoNetwork> {
	const network = new AtProtocolNetwork();
	const gatewayOf = (did: Did) => new LocalSimGateway(network, did);
	names.set(COORDINATOR, "Coordinator");
	names.set(ZONE_OWNER, "Zone owner");
	names.set(OPERATOR, scenario.operator.displayName);
	names.set(RIDER, scenario.rider.displayName);

	// 1. The coordinator (README step 6), with the services main() uses and the protocol observer.
	//    The demo shows the records themselves, and retries task spaces quickly so its timings stay
	//    close on the in-memory network.
	const coordinator = await startInMemoryCoordinator(
		network,
		COORDINATOR,
		{ onError: hooks.onError, onProtocolLog: hooks.onProtocolLog },
		{
			...DEFAULT_COORDINATOR_CONFIGS,
			observer: {
				...DEFAULT_COORDINATOR_CONFIGS.observer,
				includeRecords: true,
				spaceRetryMs: config.observerRetryMs,
			},
		},
	);

	// 2. The zone (step 8). STAND-IN for K2 (#38): the feed owner writes its declaration itself.
	//    The coordinator indexes it from the firehose and creates its feed space.
	const declaration = hivemind.feed.declaration.main.parse({
		$type: hivemind.feed.declaration.$nsid,
		...scenario.zone.declaration,
		coordinator: COORDINATOR,
		createdAt: l.toDatetimeString(new Date()),
	});
	const zoneUri = await gatewayOf(ZONE_OWNER).putRecord(
		hivemind.feed.declaration.$nsid,
		scenario.zone.rkey,
		l.asUnknown$TypedObject(declaration),
	);
	await indexed(coordinator);
	// The observer follows the zone's feed space once the coordinator has created it; wait for
	// that, so a ride started right away (--headless) is observed from its first dispatch
	await coordinator.observer?.whenFollowing(
		await feedSpaceRef(COORDINATOR, zoneUri),
	);

	// 3. The operator (step 9.1). STAND-IN for the payment service: its payment is recorded directly.
	const organization = new HivemindOrganization({
		gateway: gatewayOf(OPERATOR),
		coordinator: COORDINATOR,
	});
	const pending = await organization.registerAsOperator();
	hooks.onCall({
		place: "coordinator call",
		actor: scenario.operator.displayName,
		summary: `registered as operator: ${pending.status}`,
	});
	await coordinator.running.billing.applyPaymentEvent(
		OPERATOR,
		"paymentSucceeded",
	);
	const active = await organization.registerAsOperator();
	hooks.onCall({
		place: "coordinator call",
		actor: scenario.operator.displayName,
		summary: `registered again after its payment: ${active.status}`,
	});

	// 4. The taxis (steps 9.2 to 9.4): profile, enrollment by the operator, then the feeds. They
	//    check assignments against the coordinator's DID document as a PLC directory would serve
	//    it, since the in-memory network resolves none, and look at a task space they offered on
	//    every accessRetryMs, so the winner starts soon
	const coordinatorDocument: DidDocument = {
		id: COORDINATOR,
		verificationMethod: [
			{
				id: attestationKeyId(COORDINATOR, DEFAULT_COORDINATOR_CONFIGS.identity),
				type: "Multikey",
				controller: COORDINATOR,
				publicKeyMultibase: coordinator.attestationDidKey.slice(
					"did:key:".length,
				),
			},
		],
	};
	const verifier = new DidAttestationVerifier({
		resolveDidDocument: async (did) =>
			did === COORDINATOR ? coordinatorDocument : null,
	});
	const assignmentConfig: AssignmentConfig = {
		...DEFAULT_ASSIGNMENT_CONFIG,
		retryDelayMs: config.accessRetryMs,
		maxAccessRetryDelayMs: config.accessRetryMs,
	};
	const taxis: DemoTaxi[] = [];
	const agents: HivemindAgent[] = [];
	for (const vehicle of fleet.vehicles) {
		const did = `did:plc:demo-${vehicle.id}` as Did;
		names.set(did, vehicle.displayName);
		const gateway = gatewayOf(did);
		const behavior = new TaxiBehavior(vehicle, {
			timeScale: fleet.timeScale,
			tickMs: fleet.tickMs,
			roadDistanceFactor: fleet.roadDistanceFactor,
			onMove: (position) => hooks.onMove(did, position),
		});
		const agent = new HivemindAgent(
			{
				gateway,
				coordinator: COORDINATOR,
				profile: {
					displayName: vehicle.displayName,
					operator: OPERATOR,
					taskTypes: declaration.taskTypes,
					feeds: [zoneUri],
				},
				behavior,
				trustedCoordinators: [COORDINATOR],
				onError: hooks.onError,
			},
			{ verifier, assignmentConfig },
		);
		await agent.publishProfile();
		await organization.enrollAgent(did);
		hooks.onCall({
			place: "coordinator call",
			actor: scenario.operator.displayName,
			summary: `enrolled ${vehicle.displayName} as its agent`,
		});
		await agent.start();
		taxis.push({ did, displayName: vehicle.displayName, behavior });
		agents.push(agent);
	}

	// 5. The rider (step 10): registers; the request follows when the ride starts
	const rider = new HivemindRequester({
		gateway: gatewayOf(RIDER),
		coordinator: COORDINATOR,
	});
	const registration = await rider.register();
	hooks.onCall({
		place: "coordinator call",
		actor: scenario.rider.displayName,
		summary: `registered as requester: ${registration.status}`,
	});

	return {
		coordinator,
		zone: { uri: zoneUri, declaration },
		operator: { did: OPERATOR, displayName: scenario.operator.displayName },
		taxis,
		rider: {
			did: RIDER,
			displayName: scenario.rider.displayName,
			client: rider,
		},
		stop: async () => {
			for (const agent of agents) {
				await agent.stop();
			}
			await coordinator.stop();
		},
	};
}

// Wait until the coordinator has applied every public record written so far. Firehose deliveries
// arrive on a later turn of the event loop, so give them one first.
async function indexed(coordinator: InMemoryCoordinator): Promise<void> {
	await sleep(0);
	await coordinator.running.indexer.settled();
}
