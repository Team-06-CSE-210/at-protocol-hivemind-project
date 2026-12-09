import { setTimeout as sleep } from "node:timers/promises";
import type {
	AtUri,
	Did,
	Draft,
	FeedDeclaration,
	GeoPoint,
} from "../../core/protocol/interfaces/internal/types.js";
import { DEFAULT_STATUS_INTERVAL_MS } from "../../hivemind_sdk/agent_status.js";
import {
	type AssignmentConfig,
	DEFAULT_ASSIGNMENT_CONFIG,
} from "../../hivemind_sdk/assignment_config.js";
import { HivemindAgent } from "../../hivemind_sdk/hivemind_agent.js";
import { HivemindOrganization } from "../../hivemind_sdk/hivemind_organization.js";
import { HivemindRequester } from "../../hivemind_sdk/hivemind_requester.js";
import type { DemoConnection } from "./demo_connection.js";
import type { Coverage, ProtocolStep } from "./demo_events.js";
import { HomeArea } from "./simulation/home_area.js";
import type { RoadRouter } from "./simulation/road_routes.js";
import { covers } from "./simulation/scaled_fleet.js";
import {
	TaxiBehavior,
	type TaxiConfig,
	type TaxiFleetConfig,
} from "./simulation/taxi_behavior.js";
import { scaledIntervalMs } from "./simulation/time_scale.js";

// The taxi demo's participants, onboarded in the order of README, What the demo sets up: the feed owners
// and their zones, the operators and their taxis, the rider. Each has its own account and gateway
// and uses the SDK, so the same steps run on the in-memory network and on a PDS;
// demo_connection.ts provides either (AtprotoGateway, ADR-005). The zones overlap, so one request
// is routed into several feed spaces; a private zone lets only the agents and requesters its owner
// allowlists in. Each taxi is a HivemindAgent that verifies and carries out its assignments (K5).
// The one stand-in left: in memory, an operator's payment is recorded directly (the payment
// service comes later); a coordinator on a PDS runs without payments.
// Used by: run_demo.ts, demo_commands.ts, tests/applications/autonomous_taxi/, tests/e2e/

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Every demo account is demo-<name>: the feed owners and operators by their scenario name, the
// taxis by their vehicle id, and the rider. On a PDS each is <account>.<handle domain>; the prefix
// keeps them clear of handles a PDS reserves ("operator")
const ACCOUNT_PREFIX = "demo-";
const RIDER = "rider";

// The longest account a PDS takes: it refuses a handle whose first label is longer ("Handle too
// long"), so the in-memory network checks the same limit to catch a long name before a PDS does
const MAX_ACCOUNT_LENGTH = 18;

// Taxis set up at once: each takes a few calls to its PDS and the coordinator, so a large fleet
// starts in a fraction of the time one after another would take
const SETUP_CONCURRENCY = 8;

// How often a taxi tries its feeds while the coordinator indexes the zones: on a PDS a zone's feed
// space appears a moment after the declaration
const FEED_ATTEMPTS = 40;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Scenario
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// config/scenario.json: who declares which zones, which operator runs which vehicles of
// taxi_fleet.json in which zones, and the rider's first request
export interface DemoScenario {
	feedOwners: Array<{
		name: string;
		displayName: string;
		feeds: Array<{
			rkey: string;
			// The zone's colour on the map, and its taxis' (zone_colors.ts); not part of the record
			color: string;
			declaration: Omit<FeedDeclaration, "$type" | "coordinator" | "createdAt">;
		}>;
	}>;
	operators: Array<{
		name: string;
		displayName: string;
		// Record keys of the feeds its taxis follow
		feeds: string[];
		// Ids of its vehicles in taxi_fleet.json
		vehicles: string[];
	}>;
	rider: {
		displayName: string;
		pickup: GeoPoint;
		dropoff: GeoPoint;
		passengers: number;
		selectionMode: "auto" | "choose";
	};
}

// A call to the coordinator, as a protocol step before the runner times and numbers it
export type DemoCall = Omit<ProtocolStep, "id" | "at" | "kind" | "category">;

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
	onCall(step: DemoCall): void;
	// Another taxi follows its feeds: how many are ready, of how many
	onTaxiReady?(ready: number, total: number): void;
	// Failures in background work: the agents
	onError(error: unknown): void;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Network
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A zone: one feed declaration of a feed owner, as currently declared
export interface DemoFeed {
	uri: AtUri;
	rkey: string;
	owner: Did;
	ownerName: string;
	// The zone's colour on the map (scenario.json)
	color: string;
	declaration: Draft<FeedDeclaration>;
}

export interface DemoOperator {
	did: Did;
	displayName: string;
	// Its registration status at the coordinator (active once it pays)
	status: string;
	// The feeds its taxis follow
	feeds: AtUri[];
}

export interface DemoTaxi {
	did: Did;
	displayName: string;
	operator: Did;
	vehicle: TaxiConfig;
	behavior: TaxiBehavior;
}

// The one zone of its operator's a taxi serves, as its colour on the map shows it (zone_colors.ts):
// its own (homeZone), else the zone it starts in, else the operator's first; none for an operator
// without zones
export function ownZoneOf<F extends Pick<DemoFeed, "rkey" | "declaration">>(
	vehicle: Pick<TaxiConfig, "homeZone" | "start">,
	operatorFeeds: readonly F[],
): F | undefined {
	return (
		(vehicle.homeZone === undefined
			? undefined
			: operatorFeeds.find(({ rkey }) => rkey === vehicle.homeZone)) ??
		operatorFeeds.find(({ declaration }) =>
			covers(declaration.coverage as Coverage, vehicle.start),
		) ??
		operatorFeeds[0]
	);
}

export interface DemoNetwork {
	coordinator: Did;
	feeds: DemoFeed[];
	operators: DemoOperator[];
	taxis: DemoTaxi[];
	rider: { did: Did; displayName: string; client: HivemindRequester };
	// The feed owner declares the feed again with another answer window, under the same record key
	setAnswerWindow(feed: AtUri, answerWindowMs: number): Promise<void>;
	// The feed owner allows a requester or agent on one of its private feeds, or takes it off
	setFeedMember(feed: AtUri, subject: Did, allowed: boolean): Promise<void>;
	// An operator's payment fails (suspended, and its taxis with it) or succeeds again (active).
	// Only where the connection stands in for the payment service; rejects elsewhere
	setOperatorSuspended(operator: Did, suspended: boolean): Promise<void>;
	// Stop the agents, then what the connection runs
	stop(): Promise<void>;
}

// The rounds the fleet's free taxis may ask the route service for in one run, all together: the
// fleet's maxRounds with a service that limits or bills its requests, none without cruising. A
// service of one's own (RoadRouter.unmetered, ADR-023) has no requests to save, so every free
// taxi gets a round whenever it needs one
export function cruiseRoundsOf(
	fleet: Pick<TaxiFleetConfig, "cruise">,
	router: Pick<RoadRouter, "unmetered"> | undefined,
): number {
	if (fleet.cruise === undefined) {
		return 0;
	}
	return router?.unmetered === true
		? Number.POSITIVE_INFINITY
		: fleet.cruise.maxRounds;
}

// Whether the free taxis park while several people share the demo (run_demo.ts, People). With a
// route service that limits or bills its requests they do, as before; with one of the
// deployment's own (RoadRouter.unmetered, ADR-023) they keep driving their rounds, as a round
// costs one request that no one counts
export function parksWhenShared(
	router: Pick<RoadRouter, "unmetered"> | undefined,
): boolean {
	return router?.unmetered !== true;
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
	checkAccountNames(fleet, scenario);
	const vehicles = vehiclesByOperator(fleet, scenario);

	// 1. The zones (step 7, item 2): each owner declares its feeds (K2); the coordinator indexes them from
	//    the firehose and creates a feed space for each
	const feeds: DemoFeed[] = [];
	const owners = new Map<Did, HivemindOrganization>();
	for (const owner of scenario.feedOwners) {
		const account = await connection.participant(
			`${ACCOUNT_PREFIX}${owner.name}`,
		);
		names.set(account.did, owner.displayName);
		const organization = new HivemindOrganization({
			gateway: account.gateway,
			coordinator,
		});
		owners.set(account.did, organization);
		for (const feed of owner.feeds) {
			const declaration: Draft<FeedDeclaration> = {
				...feed.declaration,
				coordinator,
			};
			const uri = await organization.declareFeed(feed.rkey, declaration);
			await connection.whenFeedIndexed(uri);
			feeds.push({
				uri,
				rkey: feed.rkey,
				owner: account.did,
				ownerName: owner.displayName,
				color: feed.color,
				declaration,
			});
		}
	}
	const feedByRkey = new Map(feeds.map((feed) => [feed.rkey, feed]));
	const feedByUri = new Map(feeds.map((feed) => [feed.uri, feed]));

	// 2. The operators and their taxis (step 7, item 3): registration, then each taxi's profile, its
	//    enrollment, its place on private feeds, and its feeds. A taxi tries a task space it could
	//    not reach again after retryMs, so the winner starts soon
	const assignmentConfig: AssignmentConfig = {
		...DEFAULT_ASSIGNMENT_CONFIG,
		retryDelayMs: connection.retryMs,
		maxAccessRetryDelayMs: connection.retryMs,
	};
	const operators: DemoOperator[] = [];
	const taxis: DemoTaxi[] = [];
	const agents: HivemindAgent[] = [];
	// The rounds the free taxis may still ask the route service for, all together
	const cruiseBudget = { roundsLeft: cruiseRoundsOf(fleet, router) };
	// Every agent is stopped even if one fails; the first failure is passed on afterwards
	const stopAgents = async () => {
		for (const { behavior } of taxis) {
			behavior.stop();
		}
		const results = await Promise.allSettled(
			agents.map((agent) => agent.stop()),
		);
		const failed = results.find((result) => result.status === "rejected");
		if (failed !== undefined) {
			throw failed.reason;
		}
	};
	const totalTaxis = [...vehicles.values()].reduce(
		(sum, operatorVehicles) => sum + operatorVehicles.length,
		0,
	);
	try {
		for (const operatorConfig of scenario.operators) {
			const operatorFeeds = operatorConfig.feeds.map(
				(rkey) => feedByRkey.get(rkey) as DemoFeed,
			);
			// Where the operator's taxis cruise while free: a taxi's own zone (homeZone), else the
			// operator's zones
			const home =
				operatorFeeds.length === 0
					? undefined
					: new HomeArea(
							operatorFeeds.map(
								({ declaration }) => declaration.coverage as Coverage,
							),
						);
			const homeOf = (vehicle: TaxiConfig) => {
				const own =
					vehicle.homeZone === undefined
						? undefined
						: feedByRkey.get(vehicle.homeZone);
				return own === undefined
					? home
					: new HomeArea([own.declaration.coverage as Coverage]);
			};
			const operator = await registerOperator(
				connection,
				operatorConfig,
				names,
				hooks,
			);
			operators.push({
				did: operator.did,
				displayName: operatorConfig.displayName,
				status: operator.status,
				feeds: operatorFeeds.map(({ uri }) => uri),
			});
			// The operator's taxis, SETUP_CONCURRENCY at a time; each is ready once it follows its feeds.
			// A taxi serves one zone of its operator's, the one its colour shows on the map
			// (zone_colors.ts), and charges that zone's fares (taxi_fleet.json pricingByZone): its own
			// (homeZone), else the zone it starts in, else the operator's first. Its agent profile
			// lists only that zone's feed, so it is asked for that zone's rides alone
			const setUpTaxi = async (configured: TaxiConfig) => {
				const own = ownZoneOf(configured, operatorFeeds);
				const vehicle: TaxiConfig =
					own === undefined
						? configured
						: {
								...configured,
								homeZone: own.rkey,
								pricing: fleet.pricingByZone?.[own.rkey] ?? configured.pricing,
							};
				const servedFeeds = own === undefined ? operatorFeeds : [own];
				const taxi = await connection.participant(
					`${ACCOUNT_PREFIX}${vehicle.id}`,
				);
				names.set(taxi.did, vehicle.displayName);
				const taxiHome = homeOf(vehicle);
				const behavior = new TaxiBehavior(vehicle, {
					timeScale: fleet.timeScale,
					tickMs: fleet.tickMs,
					roadDistanceFactor: fleet.roadDistanceFactor,
					offerReserveMs: fleet.offerReserveMs,
					boardingSeconds: fleet.boardingSeconds,
					alightingSeconds: fleet.alightingSeconds,
					...(fleet.cruise === undefined
						? {}
						: { cruise: { config: fleet.cruise, budget: cruiseBudget } }),
					...(taxiHome === undefined ? {} : { home: taxiHome }),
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
							taskTypes: [
								...new Set(
									servedFeeds.flatMap(
										({ declaration }) => declaration.taskTypes,
									),
								),
							],
							feeds: servedFeeds.map(({ uri }) => uri),
						},
						behavior,
						trustedCoordinators: [coordinator],
						onError: hooks.onError,
						// The status for the coordinator's pre-filter (ADR-017), every so many
						// simulated seconds at any speed
						statusIntervalMs: () =>
							scaledIntervalMs(
								fleet.statusIntervalMs ?? DEFAULT_STATUS_INTERVAL_MS,
								behavior.currentTimeScale,
								fleet.timeScale,
							),
					},
					{ verifier: connection.verifier, assignmentConfig },
				);
				agents.push(agent);
				await agent.publishProfile();
				await operator.organization.enrollAgent(taxi.did);
				hooks.onCall({
					place: "coordinator call",
					actor: operatorConfig.displayName,
					summary: `enrolled ${vehicle.displayName} as its agent`,
				});
				// A private feed's owner lets the taxi read it, before the taxi follows it
				for (const feed of servedFeeds) {
					if (feed.declaration.access === "private") {
						await owners.get(feed.owner)?.setFeedMember({
							feed: feed.uri,
							subject: taxi.did,
							allowed: true,
						});
						hooks.onCall({
							place: "coordinator call",
							actor: feed.ownerName,
							summary: `allowed ${vehicle.displayName} on ${feed.declaration.displayName}`,
						});
					}
				}
				await startWhenFeedsOpen(agent, connection.retryMs);
				taxis.push({
					did: taxi.did,
					displayName: vehicle.displayName,
					operator: operator.did,
					vehicle,
					behavior,
				});
				hooks.onTaxiReady?.(taxis.length, totalTaxis);
			};
			await inBatches(
				vehicles.get(operatorConfig.name) ?? [],
				SETUP_CONCURRENCY,
				setUpTaxi,
			);
		}
		// In the fleet's order, however the setups interleaved
		const order = new Map(fleet.vehicles.map(({ id }, index) => [id, index]));
		taxis.sort(
			(a, b) => (order.get(a.vehicle.id) ?? 0) - (order.get(b.vehicle.id) ?? 0),
		);

		// 3. The rider (step 7, item 4): registers; requests follow when the rider asks for a ride
		const rider = await connection.participant(`${ACCOUNT_PREFIX}${RIDER}`);
		// Requests of earlier sessions go before this one starts (ADR-026)
		await rider.clearRequests?.();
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

		// The owner of a feed, which acts on it
		const ownerOf = (uri: AtUri) => {
			const feed = feedByUri.get(uri);
			const organization =
				feed === undefined ? undefined : owners.get(feed.owner);
			if (feed === undefined || organization === undefined) {
				throw new Error(`No feed ${uri} in this demo`);
			}
			return { feed, organization };
		};
		return {
			coordinator,
			feeds,
			operators,
			taxis,
			rider: {
				did: rider.did,
				displayName: scenario.rider.displayName,
				client,
			},
			setAnswerWindow: async (uri, answerWindowMs) => {
				const { feed, organization } = ownerOf(uri);
				const declaration = { ...feed.declaration, answerWindowMs };
				await organization.declareFeed(feed.rkey, declaration);
				feed.declaration = declaration;
			},
			setFeedMember: async (uri, subject, allowed) => {
				const { feed, organization } = ownerOf(uri);
				await organization.setFeedMember({ feed: feed.uri, subject, allowed });
			},
			setOperatorSuspended: async (operator, suspended) => {
				const report = suspended
					? connection.failPayment
					: connection.recordPayment;
				if (report === undefined) {
					throw new Error(
						"Payments can only be simulated on the in-memory network: this coordinator has no payment service",
					);
				}
				await report(operator);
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

// Every account the demo creates, demo-<name>, must fit in a PDS handle (MAX_ACCOUNT_LENGTH)
export function checkAccountNames(
	fleet: TaxiFleetConfig,
	scenario: DemoScenario,
): void {
	const names = [
		...scenario.feedOwners.map(({ name }) => name),
		...scenario.operators.map(({ name }) => name),
		...fleet.vehicles.map(({ id }) => id),
		RIDER,
	];
	const tooLong = names
		.map((name) => `${ACCOUNT_PREFIX}${name}`)
		.filter((account) => account.length > MAX_ACCOUNT_LENGTH);
	if (tooLong.length > 0) {
		throw new Error(
			`Demo accounts longer than the ${MAX_ACCOUNT_LENGTH} characters a PDS handle allows: ${tooLong.join(", ")} (scenario.json, taxi_fleet.json)`,
		);
	}
}

// The vehicles of each operator, by its scenario name. Every operator feed and vehicle must exist
function vehiclesByOperator(
	fleet: TaxiFleetConfig,
	scenario: DemoScenario,
): Map<string, TaxiConfig[]> {
	const feedRkeys = new Set(
		scenario.feedOwners.flatMap(({ feeds }) => feeds.map(({ rkey }) => rkey)),
	);
	const byId = new Map(fleet.vehicles.map((vehicle) => [vehicle.id, vehicle]));
	const result = new Map<string, TaxiConfig[]>();
	for (const operator of scenario.operators) {
		const unknownFeed = operator.feeds.find((rkey) => !feedRkeys.has(rkey));
		if (unknownFeed !== undefined) {
			throw new Error(
				`scenario.json: operator ${operator.name} follows unknown feed ${unknownFeed}`,
			);
		}
		result.set(
			operator.name,
			operator.vehicles.map((id) => {
				const vehicle = byId.get(id);
				if (vehicle === undefined) {
					throw new Error(
						`scenario.json: operator ${operator.name} runs unknown vehicle ${id} (taxi_fleet.json)`,
					);
				}
				return vehicle;
			}),
		);
	}
	return result;
}

// Register an operator: active once its payment is recorded, or at once where the coordinator runs
// without the payment service
async function registerOperator(
	connection: DemoConnection,
	config: DemoScenario["operators"][number],
	names: Map<Did, string>,
	hooks: DemoNetworkHooks,
): Promise<{ did: Did; status: string; organization: HivemindOrganization }> {
	const account = await connection.participant(
		`${ACCOUNT_PREFIX}${config.name}`,
	);
	names.set(account.did, config.displayName);
	const organization = new HivemindOrganization({
		gateway: account.gateway,
		coordinator: connection.coordinator,
	});
	const registration = await organization.registerAsOperator();
	hooks.onCall({
		place: "coordinator call",
		actor: config.displayName,
		summary: `registered as operator: ${registration.status}`,
	});
	if (registration.status === "active") {
		return { did: account.did, status: registration.status, organization };
	}
	if (connection.recordPayment === undefined) {
		throw new Error(
			`The operator is ${registration.status}: this coordinator waits for payments, but there is no payment service. Run it with billing.paymentRequired false (--local does).`,
		);
	}
	await connection.recordPayment(account.did);
	const active = await organization.registerAsOperator();
	hooks.onCall({
		place: "coordinator call",
		actor: config.displayName,
		summary: `registered again after its payment: ${active.status}`,
	});
	return { did: account.did, status: active.status, organization };
}

// Follow the agent's feeds. On a PDS the coordinator may still be indexing the zones, and a feed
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

// Run fn over the items, at most `concurrency` at a time; rejects with the first failure once the
// running ones are done
async function inBatches<Item>(
	items: readonly Item[],
	concurrency: number,
	fn: (item: Item) => Promise<void>,
): Promise<void> {
	let next = 0;
	const workers = Array.from(
		{ length: Math.min(concurrency, items.length) },
		async () => {
			while (next < items.length) {
				const item = items[next++];
				await fn(item);
			}
		},
	);
	const results = await Promise.allSettled(workers);
	const failed = results.find((result) => result.status === "rejected");
	if (failed !== undefined) {
		throw failed.reason;
	}
}
