import { readFileSync } from "node:fs";
import path from "node:path";
import {
	type BillingConfig,
	DEFAULT_BILLING_CONFIG,
} from "../../core/coordinator/config/billing_config.js";
import { extraAssignmentFeeMinor } from "../../core/coordinator/library/billing_rules.js";
import { nextRoundAt } from "../../core/coordinator/library/task_rules.js";
import {
	openProtocolLogFile,
	type ProtocolLogFile,
} from "../../core/coordinator/runtime/protocol_observer.js";
import {
	installNativeCrypto,
	NATIVE_CRYPTO_NOTE,
} from "../../core/protocol/communication/native_crypto.js";
import type { ProtocolLogEntry } from "../../core/protocol/interfaces/internal/protocol_log.js";
import type { Did } from "../../core/protocol/interfaces/internal/types.js";
import { feedSpaceRef } from "../../core/protocol/protocol_config/space_definition.js";
import {
	DEFAULT_DEMO_CONFIG,
	type DemoConfig,
	type DemoSize,
} from "./config/demo_config.js";
import { CoordinatorView } from "./coordinator_view.js";
import { Crowd } from "./crowd.js";
import { type CommandContext, runCommand } from "./demo_commands.js";
import {
	type ConnectionHooks,
	connectInMemory,
	connectToPds,
	type DemoConnection,
	pdsTargetOf,
} from "./demo_connection.js";
import type {
	Coverage,
	GeoPoint,
	Invoice,
	Operator,
	Ride,
	TaxiStatus,
	Zone,
} from "./demo_events.js";
import {
	type DemoCall,
	type DemoFeed,
	type DemoNetwork,
	type DemoScenario,
	startDemoNetwork,
} from "./demo_network.js";
import { EventStream } from "./event_stream.js";
import { placeNamerOf } from "./place_names.js";
import { RepeatedStates, type StepDraft, stepOf } from "./protocol_steps.js";
import { RiderApp } from "./rider_app.js";
import {
	OsrmRoadRouter,
	routeServiceOf,
	straightLineDistance,
} from "./simulation/road_routes.js";
import {
	type SpawnZonesConfig,
	scaledFleet,
	seededRandom,
	startsOnRoads,
	weightedZones,
} from "./simulation/scaled_fleet.js";
import type { TaxiFleetConfig } from "./simulation/taxi_behavior.js";
import { scaledIntervalMs } from "./simulation/time_scale.js";
import { taxiColorOf } from "./zone_colors.js";

// D1 (#41): the taxi network, live on the demo page (D2, view/). The coordinator, the SDK clients
// and TaxiBehavior run for real, on the in-memory network or on a PDS (demo_connection.ts): feed
// owners with overlapping zones, operators with their taxis, and a rider. The coordinator's
// protocol observer reports every record, each task's timings and every broken rule; the runner
// shows them as protocol steps, next to the calls it makes itself, and reads from them what only
// the coordinator sees (coordinator_view.ts).
//
// Run from the repository root:
//   npm run demo -- [--network memory|local|<config file>] [--space-notify-url <url>] [--headless]
//                   [--log <file>]
// --network: memory (the default) runs everything in this process. local uses the PDS of
// start_local.ts and the coordinator started with --local; a config file (the deployment's, as
// main.js --config takes it) uses that PDS and coordinator. On a PDS the demo accounts log in with
// HIVEMIND_DEMO_PASSWORD, and the protocol log needs the coordinator's password (README).
// --space-notify-url: on a deployment, the public URL at which its PDS reaches this runner's
// notification endpoint (DemoConfig.spaceNotifyPort), so the demo's accounts follow their spaces
// by push (ADR-016); the server's runner gets it from docker-compose.yml. Without it they poll. On
// the local network they always use push, at localhost.
// The page requests the rides, one at a time, and changes the zones and the time scale through
// commands (demo_commands.ts). With --headless the scenario's ride starts at once, and the process
// ends with it: exit code 0 if the ride completed without anomalies.
// With --log the protocol log is appended to the file as JSON lines (DemoConfig.protocolLogFile).
// The taxis follow the roads with a route service of DemoConfig.roadRouting (Mapbox with
// MAPBOX_ACCESS_TOKEN in .env, else FOSSGIS's public OSRM), and drive in straight lines where it
// cannot answer.
// Used by: npm run demo (package.json)

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const FLEET_FILE = "demo/autonomous_taxi/config/taxi_fleet.json";
const SCENARIO_FILE = "demo/autonomous_taxi/config/scenario.json";
// Where the demo at scale puts added taxis and the crowd's riders: each zone's share
const SPAWN_FILE = "demo/autonomous_taxi/config/spawn_zones.json";
// What the page shows for a place the address service knows no address near, or did not answer for
const NO_ADDRESS = "No address found near this point";
// The demo's size on a server, where the flags are fixed in docker-compose.yml: by name
// (DemoConfig.sizes), or as --taxis and --crowd would give it
const SIZE_VARIABLE = "HIVEMIND_DEMO_SIZE";
const TAXIS_VARIABLE = "HIVEMIND_DEMO_TAXIS";
const CROWD_VARIABLE = "HIVEMIND_DEMO_CROWD";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Start
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Set up the network and the event stream, then run the rides
async function main(): Promise<void> {
	if (installNativeCrypto()) {
		console.log(NATIVE_CRYPTO_NOTE);
	}
	const config = DEFAULT_DEMO_CONFIG;
	const headless = process.argv.includes("--headless");
	const logFile = argumentAfter("--log") ?? config.protocolLogFile;
	const network = argumentAfter("--network") ?? "memory";
	// The demo's size: taxis (the fleet's own, or as many copies of them) and a crowd of riders
	// besides the page's (crowd.ts), by flag, else by the size's name, else by the numbers in the
	// environment (deploy/demo.env); neither in a headless run, which plays one ride
	const size = sizeFrom(config);
	const taxiCount = headless
		? undefined
		: (numberAfter("--taxis") ?? size?.taxis ?? numberFrom(TAXIS_VARIABLE));
	const crowdRiders = headless
		? 0
		: (numberAfter("--crowd") ??
			size?.crowd ??
			numberFrom(CROWD_VARIABLE) ??
			0);
	const configured = {
		fleet: readJson<TaxiFleetConfig>(FLEET_FILE),
		scenario: readJson<DemoScenario>(SCENARIO_FILE),
	};
	const spawn = readJson<SpawnZonesConfig>(SPAWN_FILE);
	const scaled =
		taxiCount === undefined
			? { ...configured, copies: [] }
			: scaledFleet(
					configured.fleet,
					configured.scenario,
					taxiCount,
					weightedZones(configured.scenario, spawn.taxis),
					seededRandom(1),
				);
	const { scenario, copies } = scaled;
	let { fleet } = scaled;
	const startedAt = Date.now();
	const { pickup, dropoff } = scenario.rider;
	// What operators pay: the coordinator's default plan, which the in-memory coordinator and the
	// local one run with. The page shows each operator's invoice under it
	const billing = DEFAULT_BILLING_CONFIG;
	const stream = new EventStream(config, { pickup, dropoff }, fleet.timeScale, {
		currency: billing.currency,
		monthlyFeePerAgentMinor: billing.monthlyFeePerAgentMinor,
		includedAssignmentsPerAgent: billing.includedAssignmentsPerAgent,
		feePerThousandExtraAssignmentsMinor:
			billing.feePerThousandExtraAssignmentsMinor,
	});
	// The assignments of this run by taxi, and the operators as the page shows them
	const assignments = new Map<string, number>();
	let operators: Operator[] = [];
	const names = new Map<string, string>();
	// Zones by the feed space the coordinator dispatches into, and their names, by AT-URI
	const zoneBySpace = new Map<string, string>();
	const zoneNames = new Map<string, string>();
	const stepNames = {
		nameOf: (did: string) => names.get(did) ?? did,
		zoneNameOf: (space: string) => {
			const zone = zoneBySpace.get(space);
			return zone === undefined ? undefined : zoneNames.get(zone);
		},
	};
	const protocolLog: ProtocolLogFile | undefined =
		logFile === undefined ? undefined : openProtocolLogFile(logFile);
	let anomalies = 0;
	let nextStepId = 0;

	// Show a step on the page and in the terminal
	const show = (draft: StepDraft) => {
		const step = { id: nextStepId++, ...draft };
		const where = step.place === undefined ? step.kind : step.place;
		const who = step.actor === undefined ? "" : `${step.actor}: `;
		console.log(`[${where}] ${who}${step.summary}`);
		stream.send({ type: "step", step });
	};
	const showCall = (call: DemoCall) =>
		show({
			at: new Date().toISOString(),
			kind: "call",
			category: "setup",
			...call,
		});
	// What each taxi does, as its records show it; a taxi not in here is free
	const taxiStatuses = new Map<string, TaxiStatus>();
	const coordinatorView = new CoordinatorView({
		zoneOfSpace: (space) => zoneBySpace.get(space),
		// The crowd's tasks only count (crowd stats); the page shows its own rider's
		onTask: (task) => {
			if (!crowd?.owns(task.taskId)) {
				stream.send({ type: "coordinatorTask", task });
			}
		},
		// One more assignment on the invoice of the taxi's operator
		onAssignment: (agent) => {
			assignments.set(agent, (assignments.get(agent) ?? 0) + 1);
			operators = operators.map((operator) =>
				operator.taxiDids.includes(agent)
					? {
							...operator,
							invoice: invoiceOf(operator.taxiDids, assignments, billing),
						}
					: operator,
			);
			const operator = operators.find(({ taxiDids }) =>
				taxiDids.includes(agent),
			);
			if (operator !== undefined) {
				stream.send({ type: "operator", operator });
			}
		},
		onTaxiStatus: (did, status) => {
			taxiStatuses.set(did, status);
			stream.send({ type: "taxiStatus", did, status });
			// A rider of the crowd gets in: no longer waiting at the pickup
			crowd?.noteTaxiStatus(did, status);
		},
		// The taxi stops driving a ride that is over; the agent client would not tell it
		onRideOver: (taskId, agent) =>
			world.taxis.find(({ did }) => did === agent)?.behavior.endRide(taskId),
	});

	// Every entry of the protocol log goes into the file as it is. On a PDS that ran rides before,
	// the observer reads every space from the start, so it also reports earlier tasks, in no fixed
	// order; those stay off the page and out of the count. A task is earlier if its first entry is
	// a record written before this run started, or comes before this run's first request (the
	// page's rider's, or the crowd's start).
	// Entries without a task (accounts, feeds) describe what the rides run on and count.
	let requested = false;
	const seenTasks = new Set<string>();
	const earlierTasks = new Set<string>();
	const isEarlier = (entry: ProtocolLogEntry): boolean => {
		const { taskId } = entry;
		if (taskId === undefined) {
			return false;
		}
		if (!seenTasks.has(taskId)) {
			seenTasks.add(taskId);
			const writtenBefore =
				entry.type === "record" &&
				entry.writtenAt !== undefined &&
				Date.parse(entry.writtenAt) < startedAt;
			if (writtenBefore || !requested) {
				earlierTasks.add(taskId);
			}
		}
		return earlierTasks.has(taskId);
	};
	// Tasks whose end the observer has logged, and who waits for the next one
	const observedEnds = new Set<string>();
	const endWaiters = new Set<() => void>();
	const repeatedStates = new RepeatedStates();
	const onProtocolLog = (entry: ProtocolLogEntry) => {
		protocolLog?.write(entry);
		if (isEarlier(entry)) {
			return;
		}
		coordinatorView.observe(entry);
		if (entry.type === "anomaly") {
			anomalies++;
		}
		if (entry.type === "timing" && entry.milestone === "ended") {
			observedEnds.add(entry.taskId);
			for (const wake of endWaiters) {
				wake();
			}
		}
		// The crowd's rides only count; the page follows its own rider's step by step
		crowd?.observe(entry);
		if (entry.taskId !== undefined && crowd?.owns(entry.taskId)) {
			return;
		}
		// A task state written again unchanged is no step
		if (repeatedStates.repeats(entry)) {
			return;
		}
		const step = stepOf(entry, stepNames);
		if (step !== undefined) {
			show(step);
		}
	};
	const reportError = (error: unknown) => console.error("Demo error:", error);
	// The crowd of riders, once the taxis run
	let crowd: Crowd | undefined;

	// The route service the taxis and the rider's app share: one pace for all their requests
	const routing = routeServiceOf(config.roadRouting, process.env);
	const router =
		routing === undefined
			? undefined
			: new OsrmRoadRouter(routing.service, {
					...(routing.accessToken === undefined
						? {}
						: { accessToken: routing.accessToken }),
					onError: (error) =>
						console.error(
							"Route service (taxis drive in straight lines):",
							error,
						),
				});
	console.log(
		routing === undefined
			? "Routes: none, taxis drive in straight lines"
			: `Routes: ${routing.service.name}`,
	);

	// 0. With the page: the stream listens while the runner starts, so the page shows how far it
	//    is; commands wait until the demo runs (context, below)
	const totalTaxis = fleet.vehicles.length;
	let setup = {
		taxisReady: 0,
		taxis: totalTaxis,
		ridersReady: 0,
		riders: crowdRiders,
	};
	let context: CommandContext | undefined;
	if (!headless) {
		stream.send({ type: "setup", setup });
		stream.listen(
			() => {},
			async (command) => {
				if (context === undefined) {
					throw new Error(
						`The demo is still starting: ${setup.taxisReady} of ${setup.taxis} taxis are ready`,
					);
				}
				await runCommand(command, context);
			},
		);
		console.log(
			`Starting: the page shows how far at http://localhost:${config.eventsPort}${config.eventsPath}`,
		);
	}
	const progress = (change: Partial<typeof setup>) => {
		setup = { ...setup, ...change };
		if (!headless) {
			stream.send({ type: "setup", setup });
		}
	};

	// The added taxis come in on the roads: each start moved onto the nearest road the route
	// service finds, drawn again where that road is too far (scaled_fleet.ts)
	if (router !== undefined && copies.length > 0) {
		console.log(`Putting ${copies.length} added taxis on the roads`);
		const zoneCoverages = new Map(
			scenario.feedOwners.flatMap(({ feeds }) =>
				feeds.map(({ rkey, declaration }) => [
					rkey,
					declaration.coverage as Coverage,
				]),
			),
		);
		fleet = await startsOnRoads(fleet, copies, router, {
			maxOffRoadMeters: config.maxOffRoadMeters,
			coverageOf: (zone) => zoneCoverages.get(zone),
			random: seededRandom(2),
		});
	}

	// 1. The network: the coordinator (here, or its own process on a PDS) with the protocol
	//    observer, then everyone else
	const connection = await connect(network, config, crowdRiders > 0, {
		onProtocolLog,
		onError: reportError,
		onNote: (note) => console.log(note),
	});
	let world: DemoNetwork;
	try {
		world = await startDemoNetwork(
			connection,
			fleet,
			scenario,
			names as Map<Did, string>,
			{
				onMove: (did, position: GeoPoint) => stream.moveTaxi(did, position),
				onCourse: (did, points, onRoads, legEnd) => {
					// Roads for the crowd's rides
					if (onRoads) {
						crowd?.noteRoads(points);
					}
					stream.send({
						type: "taxiCourse",
						did,
						...(points.length === 0
							? {}
							: {
									course: {
										points,
										onRoads,
										legEnd,
										...(onRoads && routing !== undefined
											? { attribution: routing.service.attribution }
											: {}),
									},
								}),
					});
				},
				onCall: showCall,
				onError: reportError,
				onTaxiReady: (ready) => progress({ taxisReady: ready }),
			},
			router,
		);
	} catch (error) {
		await connection.stop();
		throw error;
	}

	// 2. The scene every page starts from; each zone's name for the steps in its feed space
	for (const feed of world.feeds) {
		zoneBySpace.set(await feedSpaceRef(world.coordinator, feed.uri), feed.uri);
		zoneNames.set(feed.uri, feed.declaration.displayName);
	}
	const operatorNames = new Map(
		world.operators.map(({ did, displayName }) => [did, displayName]),
	);
	operators = world.operators.map(({ did, displayName, status }) => {
		const taxiDids = world.taxis
			.filter(({ operator }) => operator === did)
			.map((taxi) => taxi.did);
		return {
			did,
			displayName,
			status,
			taxiDids,
			invoice: invoiceOf(taxiDids, assignments, billing),
		};
	});
	// Each taxi in its zone's colour, in its operator's shade there
	const colorOf = taxiColorOf(
		world.feeds,
		world.operators,
		config.operatorShades,
	);
	stream.setScene({
		zones: world.feeds.map((feed) => zoneOf(feed, world)),
		operators,
		taxis: world.taxis.map(
			({ did, displayName, operator, vehicle, behavior }) => ({
				did,
				displayName,
				operatorDid: operator,
				operatorName: operatorNames.get(operator) ?? operator,
				...colorOf({ operator, vehicle }),
				model: vehicle.model,
				plate: vehicle.plate,
				seats: vehicle.seats,
				pricing: vehicle.pricing,
				position: behavior.currentPosition,
				status: "idle",
			}),
		),
		riderPlaces: { pickup, dropoff },
		timeScale: fleet.timeScale,
		...(routing === undefined ? {} : { routing: routing.service.name }),
	});

	// The crowd: its riders register, then ask for rides in the public zones until the end
	if (crowdRiders > 0) {
		crowd = new Crowd(
			{
				riders: crowdRiders,
				pauseMs: config.crowdPauseMs,
				zones: weightedZones(scenario, spawn.riders),
				// With a route service, rides go between places on the roads the demo knows
				...(router === undefined ? {} : { onKnownRoads: true }),
			},
			{
				onStats: (stats) => stream.send({ type: "crowd", crowd: stats }),
				// The page draws the riders who wait at their pickups
				onWaiting: (riders) => stream.send({ type: "crowdRiders", riders }),
				onError: reportError,
			},
			(intervalMs) =>
				scaledIntervalMs(intervalMs, stream.timeScale, fleet.timeScale),
		);
		// The taxis start on roads (the added ones were put there): the first roads the crowd knows
		crowd.noteRoads(fleet.vehicles.map(({ start }) => start));
		await crowd.setUp(connection, world.coordinator, (ready) =>
			progress({ ridersReady: ready }),
		);
		// Its rides are this run's: from now on a new task is not an earlier one (isEarlier)
		requested = true;
		crowd.start();
		console.log(`Crowd: ${crowdRiders} riders ask for rides`);
	}
	// The demo runs: every page gets the scene
	if (!headless) {
		stream.send({ type: "setup" });
		stream.resendSnapshot();
	}

	// The address near the rider's pickup or dropoff, for the page: looked up now and whenever
	// the page moves the place; dropped if the place has moved again meanwhile
	const placeNamer = placeNamerOf(config.placeNames, process.env, reportError);
	const namePlace = (place: "pickup" | "dropoff") => {
		const point = stream.riderPlaces[place];
		placeNamer.nameOf(point).then((address) => {
			const places = stream.riderPlaces;
			if (places[place] !== point) {
				return;
			}
			const shown = address ?? NO_ADDRESS;
			stream.send({
				type: "riderPlaces",
				places:
					place === "pickup"
						? { ...places, pickupAddress: shown }
						: { ...places, dropoffAddress: shown },
			});
		}, reportError);
	};
	// 3. The rider's app, which the page or the headless run drives
	const rider = new RiderApp(
		world,
		config,
		router,
		{
			onRequesting: () => {
				requested = true;
			},
			onRide: (ride) => stream.send({ type: "ride", ride }),
			onRefused: (reason) => {
				console.log(`[rider app] ${reason}`);
				stream.send({ type: "rideRefused", reason });
			},
			onWaiting: (waiting) => {
				stream.send({
					type: "riderWaiting",
					...(waiting === undefined ? {} : { waiting }),
				});
			},
			// Followed like a ride the page requested (context, below)
			onRetry: (ended) => context?.onRide(ended),
			onError: (error) =>
				console.error("[rider app] Waiting for a taxi failed:", error),
		},
		// Its waits last longer the faster the simulation runs
		(intervalMs) =>
			scaledIntervalMs(intervalMs, stream.timeScale, fleet.timeScale),
	);

	// Where the free taxi nearest to the pickup is, of those a request of the rider could reach:
	// of an active operator on a feed the rider may post to, and within the distance the taxi
	// picks up from by its own first look (the straight line times roadDistanceFactor). Nearest
	// as the crow flies; how long it needs along the roads the route service tells
	const nearestFreeTaxi = (pickup: GeoPoint): GeoPoint | undefined => {
		const reachable = new Set(
			world.operators
				.filter(
					({ did, feeds }) =>
						operators.find((operator) => operator.did === did)?.status ===
							"active" &&
						feeds.some((uri) => {
							const zone = stream.zoneOf(uri);
							return (
								zone !== undefined &&
								(zone.access === "public" || zone.riderAllowed === true)
							);
						}),
				)
				.map(({ did }) => did),
		);
		let nearest: GeoPoint | undefined;
		let nearestMeters = Number.POSITIVE_INFINITY;
		for (const { did, operator, vehicle, behavior } of world.taxis) {
			if (
				(taxiStatuses.get(did) ?? "idle") !== "idle" ||
				!reachable.has(operator)
			) {
				continue;
			}
			const position = behavior.currentPosition;
			const meters =
				straightLineDistance(position, pickup) * fleet.roadDistanceFactor;
			if (meters <= vehicle.maxPickupDistanceMeters && meters < nearestMeters) {
				nearest = position;
				nearestMeters = meters;
			}
		}
		return nearest;
	};

	// Where a taxi would stop for the rider's places, how long the drive between them is and how
	// long the nearest free taxi needs to the pickup, for the page: asked whenever a place moves
	// (the road one place is reached by depends on the other) and after a ride (the taxis are
	// elsewhere); dropped if a place has moved again meanwhile. All from one route request: the
	// second call is answered from the first one's road check
	const suggestRoadside = () => {
		const asked = stream.riderPlaces;
		const lookAhead = async () => {
			const nearest = nearestFreeTaxi(asked.pickup);
			const roadside = await rider.roadsideOf(asked, nearest);
			const trip = await rider.tripOf(asked);
			const places = stream.riderPlaces;
			if (places.pickup !== asked.pickup || places.dropoff !== asked.dropoff) {
				return;
			}
			const {
				pickupRoadside: _pickup,
				dropoffRoadside: _dropoff,
				tripSeconds: _seconds,
				tripMeters: _meters,
				waitSeconds: _wait,
				...rest
			} = places;
			stream.send({
				type: "riderPlaces",
				places: {
					...rest,
					...(roadside.pickup === undefined
						? {}
						: { pickupRoadside: roadside.pickup }),
					...(roadside.dropoff === undefined
						? {}
						: { dropoffRoadside: roadside.dropoff }),
					...(trip === undefined
						? {}
						: {
								tripSeconds: trip.durationSeconds,
								tripMeters: trip.distanceMeters,
								// Without a free taxi now, a wait kept from an earlier look is no one's
								...(trip.waitSeconds === undefined || nearest === undefined
									? {}
									: { waitSeconds: trip.waitSeconds }),
							}),
				},
			});
		};
		lookAhead().catch(reportError);
	};
	const onPlaceMoved = (place: "pickup" | "dropoff") => {
		namePlace(place);
		suggestRoadside();
	};
	if (!headless) {
		// With the page, the free taxis drive their rounds; headless they stand, so the run
		// asks the route service only for its ride
		for (const { behavior } of world.taxis) {
			behavior.startCruising();
		}
		namePlace("pickup");
		namePlace("dropoff");
		suggestRoadside();
	}

	// The observer reads the spaces on its own schedule, so its log can trail the rider: wait
	// for it to log the ride's end, for a while, so the anomaly count covers the whole ride.
	// Whether it did: without it, no anomaly is not the same as a clean ride
	const untilObservedEnd = async (taskId: string): Promise<boolean> => {
		if (!connection.observing) {
			return false;
		}
		const deadline = Date.now() + config.observedEndWaitMs;
		while (!observedEnds.has(taskId) && Date.now() < deadline) {
			await new Promise<void>((resolve) => {
				const wake = () => {
					clearTimeout(timer);
					endWaiters.delete(wake);
					resolve();
				};
				const timer = setTimeout(wake, deadline - Date.now());
				endWaiters.add(wake);
			});
		}
		return observedEnds.has(taskId);
	};
	// Say in the terminal how a ride ended and whether the protocol was checked to its end
	const report = async (ended: Ride): Promise<boolean> => {
		const observed = await untilObservedEnd(ended.taskId);
		const checked = observed
			? `anomalies on the protocol so far: ${anomalies}`
			: connection.observing
				? `the protocol log did not show the ride's end within ${config.observedEndWaitMs / 1000} s, so the protocol was not fully checked (anomalies so far: ${anomalies})`
				: "the protocol was not checked (no protocol log)";
		console.log(`Ride ${ended.taskId} ended: ${ended.phase}; ${checked}`);
		return observed;
	};

	// 4. Headless: the scenario's ride at once, then the end
	if (headless) {
		const started = await rider.request({
			pickup,
			dropoff,
			passengers: scenario.rider.passengers,
			selectionMode: scenario.rider.selectionMode,
			autoSelect: true,
		});
		const ended = await started?.ended;
		const observed = ended === undefined ? false : await report(ended);
		await world.stop();
		await protocolLog?.close();
		// 0: completed and checked without anomaly; 2: completed, not checked; 1: anything else,
		// a ride the rider's app did not request too
		process.exitCode =
			ended === undefined || ended.phase !== "completed" || anomalies > 0
				? 1
				: observed
					? 0
					: 2;
		return;
	}

	// 4. With the page: rides on its command; changes that wait for the next round, by key
	const scheduled = new Map<string, ReturnType<typeof setTimeout>>();
	context = {
		world,
		stream,
		rider,
		limits: config.commandLimits,
		onCall: showCall,
		onPlaceMoved,
		onOperatorStatus: (did: string, status: string) => {
			operators = operators.map((operator) =>
				operator.did === did ? { ...operator, status } : operator,
			);
			const operator = operators.find((candidate) => candidate.did === did);
			if (operator !== undefined) {
				stream.send({ type: "operator", operator });
			}
		},
		onRide: (ended: Promise<Ride>) => {
			// After the ride the taxis are elsewhere: look at the wait for the next one again
			ended
				.then(report)
				.then(suggestRoadside)
				.catch((error) => console.error("The ride failed:", error));
		},
		// The coordinator's rounds run at the multiples of its interval since 1970 (ADR-012); on a
		// PDS that is the deployment config's. Without rounds a new speed applies at once
		nextRoundAt: () =>
			connection.assignmentIntervalMs > 0
				? nextRoundAt(new Date(), connection.assignmentIntervalMs)
				: new Date(),
		schedule: (key: string, at: Date, run: () => void) => {
			clearTimeout(scheduled.get(key));
			scheduled.set(
				key,
				setTimeout(
					() => {
						scheduled.delete(key);
						run();
					},
					Math.max(0, at.getTime() - Date.now()),
				),
			);
		},
	};
	console.log(
		`Ready: run the demo page (view/) and request rides there, or follow the events with curl -N http://localhost:${config.eventsPort}${config.eventsPath}. Press Ctrl+C to stop.`,
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A feed as the page shows it: its declaration, who declared it, who follows it. A private zone
// starts without the rider on its allowlist (demo_network.ts allows only the taxis)
function zoneOf(feed: DemoFeed, world: DemoNetwork): Zone {
	const { declaration } = feed;
	const access = declaration.access === "private" ? "private" : "public";
	return {
		uri: feed.uri,
		displayName: declaration.displayName,
		color: feed.color,
		coverage: declaration.coverage as Zone["coverage"],
		access,
		ownerName: feed.ownerName,
		answerWindowMs: declaration.answerWindowMs,
		...(declaration.coversWholeTask === true ? { coversWholeTask: true } : {}),
		operatorDids: world.operators
			.filter(({ feeds }) => feeds.includes(feed.uri))
			.map(({ did }) => did),
		...(access === "private" ? { riderAllowed: false } : {}),
	};
}

// What an operator owes for the month: the flat fee for each of its taxis, and the fee for the
// assignments of each above the included ones (core/coordinator/library/billing_rules.ts)
function invoiceOf(
	taxiDids: string[],
	assignments: Map<string, number>,
	billing: BillingConfig,
): Invoice {
	const counts = taxiDids.map((did) => assignments.get(did) ?? 0);
	return {
		flatFeeMinor: taxiDids.length * billing.monthlyFeePerAgentMinor,
		assignments: counts.reduce((sum, count) => sum + count, 0),
		usageFeeMinor: counts.reduce(
			(sum, count) => sum + extraAssignmentFeeMinor(count, billing),
			0,
		),
	};
}

// The network --network names: memory, local, or a deployment's config file. With a crowd, the
// protocol log on a PDS leaves out the offer intake (PdsTarget.followOfferIntake)
async function connect(
	network: string,
	config: DemoConfig,
	crowd: boolean,
	hooks: ConnectionHooks,
): Promise<DemoConnection> {
	if (network === "memory") {
		return connectInMemory(config, hooks);
	}
	// --demo-pds: on the local network, the demo's accounts on the second local PDS (ADR-019);
	// a deployment's config names its demo PDS itself (demo.pdsUrl)
	const target = await pdsTargetOf(network, {
		demoPds: process.argv.includes("--demo-pds"),
	});
	const spaceNotifyUrl = argumentAfter("--space-notify-url");
	console.log(
		`On ${target.configs.identity.pdsUrl}, coordinator ${target.configs.identity.accountIdentifier}${target.accountsPdsUrl === undefined ? "" : `; the demo's accounts on ${target.accountsPdsUrl}`}`,
	);
	return connectToPds(
		{
			...target,
			...(spaceNotifyUrl === undefined ? {} : { spaceNotifyUrl }),
			followOfferIntake: !crowd,
		},
		config,
		hooks,
	);
}

// The value after a command-line flag, if the flag is there
function argumentAfter(flag: string): string | undefined {
	const index = process.argv.indexOf(flag);
	return index === -1 ? undefined : process.argv[index + 1];
}

// A whole number of at least 0 after a command-line flag, if the flag is there
function numberAfter(flag: string): number | undefined {
	return wholeNumber(flag, argumentAfter(flag));
}

// The size HIVEMIND_DEMO_SIZE names, if it is set and not empty; the numbers it overrides are
// named in the terminal
function sizeFrom(
	config: DemoConfig,
): { taxis: number; crowd: number } | undefined {
	const name = process.env[SIZE_VARIABLE]?.trim();
	if (name === undefined || name === "") {
		return undefined;
	}
	if (!Object.hasOwn(config.sizes, name)) {
		throw new Error(
			`${SIZE_VARIABLE} takes ${Object.keys(config.sizes).join(", ")}, not ${name}`,
		);
	}
	const size = config.sizes[name as DemoSize];
	const ignored = [TAXIS_VARIABLE, CROWD_VARIABLE].filter(
		(variable) => (process.env[variable] ?? "") !== "",
	);
	console.log(
		`Size ${name}: ${size.taxis} taxis, ${size.crowd} riders in the crowd${ignored.length === 0 ? "" : ` (${ignored.join(" and ")} ignored)`}`,
	);
	return size;
}

// A whole number of at least 0 in an environment variable, if it is set and not empty
function numberFrom(variable: string): number | undefined {
	const value = process.env[variable];
	return value === "" ? undefined : wholeNumber(variable, value);
}

function wholeNumber(
	name: string,
	value: string | undefined,
): number | undefined {
	if (value === undefined) {
		return undefined;
	}
	const number = Number(value);
	if (value.trim() === "" || !Number.isInteger(number) || number < 0) {
		throw new Error(`${name} takes a whole number, not ${value}`);
	}
	return number;
}

// Read a JSON file relative to the repository root, where npm run demo runs
function readJson<T>(relativePath: string): T {
	return JSON.parse(
		readFileSync(path.join(process.cwd(), relativePath), "utf8"),
	) as T;
}

await main();
