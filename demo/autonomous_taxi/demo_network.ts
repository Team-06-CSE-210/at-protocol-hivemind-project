import { setTimeout as sleep } from "node:timers/promises";
import { TID } from "@atproto/common-web";
import { l } from "@atproto/lex";
import { DEFAULT_TASKS_CONFIG } from "../../core/coordinator/config/tasks_config.js";
import {
	DEFAULT_COORDINATOR_CONFIGS,
	type InMemoryCoordinator,
	startInMemoryCoordinator,
} from "../../core/coordinator/main.js";
import { LocalSimGateway } from "../../core/protocol/communication/in_memory/at_gateway_localsim.js";
import { AtProtocolNetwork } from "../../core/protocol/communication/in_memory/at_protocol_network.js";
import * as hivemind from "../../core/protocol/generated/com/hivemind-network.js";
import {
	type RecordChange,
	SpaceAccessDeniedError,
} from "../../core/protocol/interfaces/internal/atproto_gateway.js";
import type {
	AgentBehavior,
	OfferAnswer,
	ProgressReporter,
} from "../../core/protocol/interfaces/internal/client_lib.js";
import type { ProtocolLogEntry } from "../../core/protocol/interfaces/internal/protocol_log.js";
import type {
	AgentProgress,
	Assignment,
	AtUri,
	Did,
	Dispatch,
	Draft,
	FeedDeclaration,
	GeoPoint,
	SpaceRef,
} from "../../core/protocol/interfaces/internal/types.js";
import {
	feedSpaceRef,
	taskSpaceRef,
} from "../../core/protocol/protocol_config/space_definition.js";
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
// core/coordinator/main.ts), with its protocol observer on. Stand-ins, each to be replaced by its
// work package:
// - the zone owner writes its feed.declaration directly, without an SDK call (K2)
// - the operator's payment is recorded directly (payment service, later)
// - the winning taxi follows its task space and reports progress itself (K5): AssignmentStandIn
// Used by: run_demo.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Accounts of the demo. The in-memory network resolves no DID documents, so any DID works.
const COORDINATOR: Did = "did:plc:demo-coordinator";
const ZONE_OWNER: Did = "did:plc:demo-zone-owner";
const OPERATOR: Did = "did:plc:demo-operator";
const RIDER: Did = "did:plc:demo-rider";

const PROGRESS_COLLECTION = hivemind.agent.progress.$nsid;
const ASSIGNMENT_COLLECTION = hivemind.coordinator.assignment.$nsid;

// Record key of the assignment in the task space (coordinator/assignment.json: key literal:self)
const SELF_RKEY = "self";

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
	// Failures in background work: coordinator, agents, the K5 stand-in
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
	// Stop the agents, the K5 stand-ins and the coordinator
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

	// 4. The taxis (steps 9.2 to 9.4): profile, enrollment by the operator, then the feeds
	const taxis: DemoTaxi[] = [];
	const agents: HivemindAgent[] = [];
	const standIns: AssignmentStandIn[] = [];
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
		const standIn = new AssignmentStandIn(
			behavior,
			gateway,
			COORDINATOR,
			config.accessRetryMs,
			hooks.onError,
		);
		const agent = new HivemindAgent({
			gateway,
			coordinator: COORDINATOR,
			profile: {
				displayName: vehicle.displayName,
				operator: OPERATOR,
				taskTypes: declaration.taskTypes,
				feeds: [zoneUri],
			},
			behavior: standIn,
			trustedCoordinators: [COORDINATOR],
			onError: hooks.onError,
		});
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
		standIns.push(standIn);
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
			for (const standIn of standIns) {
				standIn.stop();
			}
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

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Assignment handling (K5)
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// STAND-IN for K5 (#39): HivemindAgent does not act on assignments yet. This behavior answers
// dispatches through TaxiBehavior and, after an accept, does what K5 will: it follows the task's
// space. The coordinator lets only the winner in (task_lifecycle.md, Who learns what), which then
// reads its assignment and reports progress there. Not done here: verifying the attestation
// (AttestationVerifier), declining the taxi's other open tasks, onLost.
class AssignmentStandIn implements AgentBehavior {
	private stopped = false;
	private readonly stopWatches: (() => void)[] = [];

	// Answer and drive with the taxi; follow task spaces with its gateway
	constructor(
		private readonly taxi: TaxiBehavior,
		private readonly gateway: LocalSimGateway,
		private readonly coordinator: Did,
		private readonly accessRetryMs: number,
		private readonly onError: (error: unknown) => void,
	) {}

	// Answer through the taxi; after an accept, wait to learn whether it won
	async onDispatch(dispatch: Dispatch): Promise<OfferAnswer> {
		const answer = await this.taxi.onDispatch(dispatch);
		if (answer.decision === "accept") {
			this.waitForAccess(dispatch).catch(this.onError);
		}
		return answer;
	}

	// Carry out an assignment with the taxi
	onAssignment(
		assignment: Assignment,
		report: ProgressReporter,
	): Promise<void> {
		return this.taxi.onAssignment(assignment, report);
	}

	// Stop waiting for access and stop following task spaces
	stop(): void {
		this.stopped = true;
		for (const stopWatch of this.stopWatches) {
			stopWatch();
		}
	}

	// Try to follow the task space until the coordinator could still assign: respondBy, plus the
	// selection window in choose mode (tasks_config.ts). A refusal means not (yet) the winner.
	private async waitForAccess(dispatch: Dispatch): Promise<void> {
		const space = taskSpaceRef(this.coordinator, dispatch.taskId);
		const giveUpAt =
			Date.parse(dispatch.respondBy) + DEFAULT_TASKS_CONFIG.selectionWindowMs;
		let started = false;
		while (!this.stopped && Date.now() < giveUpAt) {
			try {
				const stopWatch = await this.gateway.watchSpace(space, (change) => {
					// Act on the coordinator's assignment for this taxi, once
					const assignment = assignmentIn(change, this.coordinator);
					if (
						started ||
						assignment === undefined ||
						assignment.agent !== this.gateway.did
					) {
						return;
					}
					started = true;
					this.taxi
						.onAssignment(assignment, (progress) =>
							this.report(space, progress),
						)
						.catch(this.onError);
				});
				this.stopWatches.push(stopWatch);
				return;
			} catch (error) {
				if (!(error instanceof SpaceAccessDeniedError)) {
					throw error;
				}
				await sleep(this.accessRetryMs);
			}
		}
	}

	// Write one agent.progress record (record key a TID) into the task space
	private async report(
		space: SpaceRef,
		draft: Draft<AgentProgress>,
	): Promise<void> {
		const progress = hivemind.agent.progress.main.parse({
			$type: PROGRESS_COLLECTION,
			...draft,
			createdAt: l.toDatetimeString(new Date()),
		});
		await this.gateway.putSpaceRecord(
			space,
			PROGRESS_COLLECTION,
			TID.nextStr(),
			l.asUnknown$TypedObject(progress),
		);
	}
}

// The assignment in a task-space change, if the coordinator wrote a valid one
function assignmentIn(
	change: RecordChange,
	coordinator: Did,
): Assignment | undefined {
	const { action, author, collection, rkey, record } = change;
	if (
		action === "delete" ||
		author !== coordinator ||
		collection !== ASSIGNMENT_COLLECTION ||
		rkey !== SELF_RKEY
	) {
		return undefined;
	}
	const parsed = hivemind.coordinator.assignment.main.safeParse(record);
	return parsed.success ? parsed.value : undefined;
}
