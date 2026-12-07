import { setTimeout as sleep } from "node:timers/promises";
import type {
	AtUri,
	Did,
	Draft,
	FeedDeclaration,
	GeoPoint,
} from "../../core/protocol/interfaces/internal/types.js";
import {
	type AssignmentConfig,
	DEFAULT_ASSIGNMENT_CONFIG,
} from "../../hivemind_sdk/assignment_config.js";
import { HivemindAgent } from "../../hivemind_sdk/hivemind_agent.js";
import { HivemindOrganization } from "../../hivemind_sdk/hivemind_organization.js";
import { HivemindRequester } from "../../hivemind_sdk/hivemind_requester.js";
import type { DemoConnection } from "./demo_connection.js";
import type { ProtocolStep } from "./demo_events.js";
import type { RoadRouter } from "./simulation/road_routes.js";
import {
	TaxiBehavior,
	type TaxiFleetConfig,
} from "./simulation/taxi_behavior.js";

// The taxi demo's participants, onboarded in the order of README step 7 (items 2 to 4): the zone, the
// operator and its taxis, the rider. Each has its own account and gateway and uses the SDK, so
// the same steps run on the in-memory network and on a PDS; demo_connection.ts provides either
// (AtprotoGateway, ADR-005). Each taxi is a HivemindAgent that verifies and carries out its
// assignments (K5). The one stand-in left: in memory, the operator's payment is recorded
// directly (the payment service comes later); a coordinator on a PDS runs without payments.
// Used by: run_demo.ts, tests/e2e/

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Names of the demo's accounts, the taxis' after their vehicle ids. On a PDS each is
// <name>.<handle domain>; the prefix keeps them clear of handles a PDS reserves ("operator")
const ZONE_OWNER = "demo-zone-owner";
const OPERATOR = "demo-operator";
const RIDER = "demo-rider";
const TAXI_PREFIX = "demo-";

// How often a taxi tries its feeds while the coordinator indexes the zone: on a PDS the zone's
// feed space appears a moment after the declaration
const FEED_ATTEMPTS = 40;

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

// What the demo runner learns while the participants are set up
export interface DemoNetworkHooks {
	// A taxi moved (TaxiBehavior's onMove)
	onMove(taxi: Did, position: GeoPoint): void;
	// A taxi's way ahead changed (TaxiBehavior's onCourse); for the map only
	onCourse?(
		taxi: Did,
		points: GeoPoint[],
		onRoads: boolean,
		legEnd: number,
	): void;
	// A call to the coordinator; records reach the protocol log instead
	onCall(step: Omit<ProtocolStep, "at" | "kind">): void;
	// Failures in background work: the agents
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
	coordinator: Did;
	// The zone's feed declaration, as its owner declared it
	zone: { uri: AtUri; declaration: Draft<FeedDeclaration> };
	operator: { did: Did; displayName: string };
	taxis: DemoTaxi[];
	rider: { did: Did; displayName: string; client: HivemindRequester };
	// Stop the agents, then what the connection runs
	stop(): Promise<void>;
}

// Onboard everyone on the connection. names receives each account's display name. The taxis
// drive along the roads with router, in straight lines without one.
export async function startDemoNetwork(
	connection: DemoConnection,
	fleet: TaxiFleetConfig,
	scenario: DemoScenario,
	names: Map<Did, string>,
	hooks: DemoNetworkHooks,
	router?: RoadRouter,
): Promise<DemoNetwork> {
	const { coordinator } = connection;
	names.set(coordinator, "Coordinator");

	// 1. The zone (step 7.2): its owner declares it as a feed (K2); the coordinator indexes it from
	//    the firehose and creates its feed space
	const zoneOwner = await connection.participant(ZONE_OWNER);
	names.set(zoneOwner.did, "Zone owner");
	const declaration: Draft<FeedDeclaration> = {
		...scenario.zone.declaration,
		coordinator,
	};
	const zoneUri = await new HivemindOrganization({
		gateway: zoneOwner.gateway,
		coordinator,
	}).declareFeed(scenario.zone.rkey, declaration);
	await connection.whenFeedIndexed(zoneUri);

	// 2. The operator (step 7.3): active once its payment is recorded, or at once where the
	//    coordinator runs without the payment service
	const operator = await connection.participant(OPERATOR);
	names.set(operator.did, scenario.operator.displayName);
	const organization = new HivemindOrganization({
		gateway: operator.gateway,
		coordinator,
	});
	const registration = await organization.registerAsOperator();
	hooks.onCall({
		place: "coordinator call",
		actor: scenario.operator.displayName,
		summary: `registered as operator: ${registration.status}`,
	});
	if (registration.status !== "active") {
		if (connection.recordPayment === undefined) {
			throw new Error(
				`The operator is ${registration.status}: this coordinator waits for payments, but there is no payment service. Run it with billing.paymentRequired false (--local does).`,
			);
		}
		await connection.recordPayment(operator.did);
		const active = await organization.registerAsOperator();
		hooks.onCall({
			place: "coordinator call",
			actor: scenario.operator.displayName,
			summary: `registered again after its payment: ${active.status}`,
		});
	}

	// 3. The taxis (step 7.3): profile, enrollment by the operator, then the feeds. A taxi
	//    looks at the task space of a task it accepted every retryMs, so the winner starts soon
	const assignmentConfig: AssignmentConfig = {
		...DEFAULT_ASSIGNMENT_CONFIG,
		retryDelayMs: connection.retryMs,
		maxAccessRetryDelayMs: connection.retryMs,
	};
	const taxis: DemoTaxi[] = [];
	const agents: HivemindAgent[] = [];
	// Every agent is stopped even if one fails; the first failure is passed on afterwards
	const stopAgents = async () => {
		const results = await Promise.allSettled(
			agents.map((agent) => agent.stop()),
		);
		const failed = results.find((result) => result.status === "rejected");
		if (failed !== undefined) {
			throw failed.reason;
		}
	};
	try {
		for (const vehicle of fleet.vehicles) {
			const taxi = await connection.participant(`${TAXI_PREFIX}${vehicle.id}`);
			names.set(taxi.did, vehicle.displayName);
			const behavior = new TaxiBehavior(vehicle, {
				timeScale: fleet.timeScale,
				tickMs: fleet.tickMs,
				roadDistanceFactor: fleet.roadDistanceFactor,
				offerReserveMs: fleet.offerReserveMs,
				onMove: (position) => hooks.onMove(taxi.did, position),
				router,
				onCourse: (points, onRoads, legEnd) =>
					hooks.onCourse?.(taxi.did, points, onRoads, legEnd),
			});
			const agent = new HivemindAgent(
				{
					gateway: taxi.gateway,
					coordinator,
					profile: {
						displayName: vehicle.displayName,
						operator: operator.did,
						taskTypes: declaration.taskTypes,
						feeds: [zoneUri],
					},
					behavior,
					trustedCoordinators: [coordinator],
					onError: hooks.onError,
				},
				{ verifier: connection.verifier, assignmentConfig },
			);
			agents.push(agent);
			await agent.publishProfile();
			await organization.enrollAgent(taxi.did);
			hooks.onCall({
				place: "coordinator call",
				actor: scenario.operator.displayName,
				summary: `enrolled ${vehicle.displayName} as its agent`,
			});
			await startWhenFeedsOpen(agent, connection.retryMs);
			taxis.push({ did: taxi.did, displayName: vehicle.displayName, behavior });
		}

		// 4. The rider (step 7.4): registers; the request follows when the ride starts
		const rider = await connection.participant(RIDER);
		names.set(rider.did, scenario.rider.displayName);
		const client = new HivemindRequester({
			gateway: rider.gateway,
			coordinator,
		});
		const riderRegistration = await client.register();
		hooks.onCall({
			place: "coordinator call",
			actor: scenario.rider.displayName,
			summary: `registered as requester: ${riderRegistration.status}`,
		});
		return {
			coordinator,
			zone: { uri: zoneUri, declaration },
			operator: {
				did: operator.did,
				displayName: scenario.operator.displayName,
			},
			taxis,
			rider: {
				did: rider.did,
				displayName: scenario.rider.displayName,
				client,
			},
			// The connection stops even if an agent does not
			stop: async () => {
				try {
					await stopAgents();
				} finally {
					await connection.stop();
				}
			},
		};
	} catch (error) {
		// The taxis already follow their feeds; the caller stops the connection
		await stopAgents().catch(hooks.onError);
		throw error;
	}
}

// Follow the agent's feeds. On a PDS the coordinator may still be indexing the zone, and its feed
// space refuses until it exists, so the agent tries again for a while
async function startWhenFeedsOpen(
	agent: HivemindAgent,
	retryMs: number,
): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await agent.start();
			return;
		} catch (error) {
			if (attempt >= FEED_ATTEMPTS) {
				throw error;
			}
			await sleep(retryMs);
		}
	}
}
