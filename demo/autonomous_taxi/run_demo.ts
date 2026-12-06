import { readFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { l } from "@atproto/lex";
import {
	openProtocolLogFile,
	type ProtocolLogFile,
} from "../../core/coordinator/runtime/protocol_observer.js";
import * as hivemind from "../../core/protocol/generated/com/hivemind-network.js";
import type { TaskHandle } from "../../core/protocol/interfaces/internal/client_lib.js";
import type { ProtocolLogEntry } from "../../core/protocol/interfaces/internal/protocol_log.js";
import { isEndPhase } from "../../core/protocol/interfaces/internal/task_phases.js";
import type {
	Did,
	TaskState,
} from "../../core/protocol/interfaces/internal/types.js";
import { feedSpaceRef } from "../../core/protocol/protocol_config/space_definition.js";
import { DEFAULT_DEMO_CONFIG, type DemoConfig } from "./config/demo_config.js";
import {
	type ConnectionHooks,
	connectInMemory,
	connectToPds,
	type DemoConnection,
	pdsTargetOf,
} from "./demo_connection.js";
import type {
	DemoEvent,
	GeoPoint,
	ProtocolStep,
	Ride,
	TaskPhase,
	Taxi,
	Zone,
} from "./demo_events.js";
import {
	type DemoNetwork,
	type DemoScenario,
	startDemoNetwork,
} from "./demo_network.js";
import { stepOf } from "./protocol_steps.js";
import {
	NO_ROAD,
	OsrmRoadRouter,
	type RoadRouter,
	routeServiceOf,
	stopsFarFromRoad,
} from "./simulation/road_routes.js";
import type { TaxiFleetConfig } from "./simulation/taxi_behavior.js";

// D1 (#41): one ride end to end, streamed to the map (D2, view/). The coordinator, the SDK clients
// and TaxiBehavior run for real, on the in-memory network or on a PDS (demo_connection.ts). The
// coordinator's protocol observer reports every record, each task's timings and every broken rule;
// the runner shows them as protocol steps, next to the calls it makes itself.
//
// Run from the repository root:
//   npm run demo -- [--network memory|local|<config file>] [--headless] [--log <file>]
// --network: memory (the default) runs everything in this process. local uses the PDS of
// start_local.ts and the coordinator started with --local; a config file (the deployment's, as
// main.js --config takes it) uses that PDS and coordinator. On a PDS the demo accounts log in with
// HIVEMIND_DEMO_PASSWORD, and the protocol log needs the coordinator's password (README).
// The ride starts when the first map connects to the event stream. With --headless it starts at
// once, and the process ends with the ride: exit code 0 if the ride completed without anomalies.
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
const RIDE_REQUEST_TYPE = "com.hivemind-network.mobility.ride#request";

// What the rider's app says when a stop has no road near it, by stop: pickup, dropoff
const NO_ROAD_NEAR = [
	"No available road found near pickup location",
	"No available road found near drop-off location",
];
// ... and when both lie near roads that do not connect (one on an island, say)
const NO_ROAD_BETWEEN = "No road connects the pickup and drop-off locations";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Demo state and event stream
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// What a map that connects now needs: the current state, and the latest steps
interface DemoState {
	zones: Zone[];
	taxis: Map<string, Taxi>;
	ride?: Ride;
	refusal?: string;
	steps: ProtocolStep[];
}

// Keep the state current and send each event to every connected map
class EventStream {
	private readonly state: DemoState = {
		zones: [],
		taxis: new Map(),
		steps: [],
	};
	private readonly viewers = new Set<ServerResponse>();
	private server?: Server;

	// Keep the given settings; nothing listens before listen()
	constructor(private readonly config: DemoConfig) {}

	// Set the zones and taxis every snapshot starts from
	setScene(zones: Zone[], taxis: Taxi[]): void {
		this.state.zones = zones;
		for (const taxi of taxis) {
			this.state.taxis.set(taxi.did, taxi);
		}
	}

	// Serve server-sent events at config.eventsPath; call onViewer for every map that connects
	listen(onViewer: () => void): void {
		const { eventsPort, eventsPath } = this.config;
		this.server = createServer((request, response) => {
			if (request.url !== eventsPath) {
				response.writeHead(404).end();
				return;
			}
			// Any origin: the map runs on its own port (view/, next dev)
			response.writeHead(200, {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				"Access-Control-Allow-Origin": "*",
			});
			this.write(response, this.snapshot());
			this.viewers.add(response);
			request.on("close", () => this.viewers.delete(response));
			onViewer();
		}).listen(eventsPort);
	}

	// Close every stream and stop listening
	close(): void {
		for (const viewer of this.viewers) {
			viewer.end();
		}
		this.server?.close();
	}

	// Apply an event to the state, then send it
	send(event: DemoEvent): void {
		if (event.type === "taxiMoved") {
			const taxi = this.state.taxis.get(event.did);
			if (taxi !== undefined) {
				taxi.position = event.position;
			}
		} else if (event.type === "taxiCourse") {
			const taxi = this.state.taxis.get(event.did);
			if (taxi !== undefined) {
				taxi.course = event.course;
			}
		} else if (event.type === "rideRefused") {
			this.state.refusal = event.reason;
		} else if (event.type === "ride") {
			this.state.ride = event.ride;
		} else if (event.type === "step") {
			this.state.steps.push(event.step);
		}
		for (const viewer of this.viewers) {
			this.write(viewer, event);
		}
	}

	// The current state as one event; only the latest steps, so it stays small
	private snapshot(): DemoEvent {
		const { zones, taxis, ride, refusal, steps } = this.state;
		return {
			type: "snapshot",
			zones,
			taxis: [...taxis.values()],
			...(ride === undefined ? {} : { ride }),
			...(refusal === undefined ? {} : { refusal }),
			steps: steps.slice(-this.config.maxStepsInSnapshot),
		};
	}

	// Send one event as a server-sent event
	private write(viewer: ServerResponse, event: DemoEvent): void {
		viewer.write(`data: ${JSON.stringify(event)}\n\n`);
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// The ride
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Request the ride and follow it through the rider's task handle until it ends. Like a rider's
// app, it first checks that the pickup and the dropoff lie near a road; if one does not, it does
// not request the ride, tells the maps why, and resolves with undefined.
async function runRide(
	world: DemoNetwork,
	scenario: DemoScenario,
	config: DemoConfig,
	stream: EventStream,
	onTask: (taskId: string) => void,
	router: RoadRouter | undefined,
): Promise<Ride | undefined> {
	const { pickup, dropoff, passengers, selectionMode } = scenario.rider;
	const refusal = await roadRefusalOf(
		router,
		[pickup, dropoff],
		config.maxOffRoadMeters,
	);
	if (refusal !== undefined) {
		console.log(`[rider app] ${refusal}`);
		stream.send({ type: "rideRefused", reason: refusal });
		return undefined;
	}
	// Checked with the ride lexicon here; the SDK checks it again with the task type's module
	const payload = hivemind.mobility.ride.request.parse({
		$type: RIDE_REQUEST_TYPE,
		pickup,
		dropoff,
		passengers,
	});
	const task = await world.rider.client.request(
		l.asUnknown$TypedObject({ ...payload, $type: RIDE_REQUEST_TYPE }),
		{ selectionMode },
	);
	onTask(task.taskId);
	let ride: Ride = {
		taskId: task.taskId,
		selectionMode,
		pickup,
		dropoff,
		options: [],
	};
	stream.send({ type: "ride", ride });

	return new Promise<Ride>((resolve, reject) => {
		task.ready.catch(reject);
		let selecting = false;

		// Every change replaces the ride as the rider sees it; the ride is over once the handle has
		// all it needs (hivemind_sdk/_hivemind_sdk.md, The handle closes itself)
		const update = (change: Partial<Ride>) => {
			ride = { ...ride, ...change };
			stream.send({ type: "ride", ride });
			if (hasEnded(ride)) {
				resolve(ride);
			}
		};

		task.onState((state) => {
			update({
				phase: state.phase as TaskPhase,
				options: (state.options ?? []).map(({ agent, score }) => ({
					agent,
					score,
				})),
				...(state.assignedAgent === undefined
					? {}
					: { assignedAgent: state.assignedAgent }),
				...(state.failureReason === undefined
					? {}
					: { failureReason: state.failureReason }),
			});
			// The state is written again until the space shows it; select once
			if (state.phase === "awaitingSelection" && !selecting) {
				selecting = true;
				selectBest(task, state, config).catch(reject);
			}
		});
		task.onProgress((progress) => update({ progress: progress.status }));
	});
}

// Why the rider's app does not request a ride: a stop (pickup, dropoff) farther than
// maxOffRoadMeters from any road the router finds, or no road joining the two. When the service
// answers that no road joins them, the app asks for each stop alone to tell whether one lies too
// far off. Without a router, or when it does not answer, the app cannot tell and requests the
// ride; the taxis then drive in straight lines.
async function roadRefusalOf(
	router: RoadRouter | undefined,
	stops: [GeoPoint, GeoPoint],
	maxOffRoadMeters: number,
): Promise<string | undefined> {
	if (router === undefined) {
		return undefined;
	}
	const legs = await router.route(stops);
	if (legs === undefined) {
		return undefined;
	}
	const far =
		legs === NO_ROAD
			? await stopsFarAlone(router, stops, maxOffRoadMeters)
			: stopsFarFromRoad(legs, maxOffRoadMeters);
	if (far === undefined) {
		return undefined;
	}
	if (far.length === 0) {
		return legs === NO_ROAD ? NO_ROAD_BETWEEN : undefined;
	}
	return far.map((stop) => NO_ROAD_NEAR[stop]).join(". ");
}

// The stops, by index, that lie farther than maxMeters off the road, each asked for alone as a
// route from the stop to itself; undefined if none is too far and the router did not answer for
// one of them, so the app cannot tell
async function stopsFarAlone(
	router: RoadRouter,
	stops: GeoPoint[],
	maxMeters: number,
): Promise<number[] | undefined> {
	const far: number[] = [];
	let unknown = false;
	for (const [index, stop] of stops.entries()) {
		const alone = await router.route([stop, stop]);
		if (alone === undefined) {
			unknown = true;
		} else if (
			alone === NO_ROAD ||
			stopsFarFromRoad(alone, maxMeters).length > 0
		) {
			far.push(index);
		}
	}
	return far.length === 0 && unknown ? undefined : far;
}

// Choose mode: the rider takes the best-ranked option after a short look at the options
async function selectBest(
	task: TaskHandle,
	state: TaskState,
	config: DemoConfig,
): Promise<void> {
	const [best] = state.options ?? [];
	if (best === undefined) {
		return;
	}
	await sleep(config.selectionDelayMs);
	await task.select(best.optionId);
}

// An end phase, and for a result the taxi reported (completed, or failed by the taxi) also its
// final report
function hasEnded({
	phase,
	assignedAgent,
	progress,
	failureReason,
}: Ride): boolean {
	if (phase === undefined || !isEndPhase(phase)) {
		return false;
	}
	// The SDK handle's rule: only a result the agent reported has a report still to come
	const reportedByAgent =
		phase === "completed" ||
		(phase === "failed" &&
			(failureReason === undefined || failureReason === "agentReported"));
	return !reportedByAgent || assignedAgent === undefined || progress === phase;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Start
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Set up the network and the event stream, then run the ride
async function main(): Promise<void> {
	const config = DEFAULT_DEMO_CONFIG;
	const headless = process.argv.includes("--headless");
	const logFile = argumentAfter("--log") ?? config.protocolLogFile;
	const network = argumentAfter("--network") ?? "memory";
	const fleet = readJson<TaxiFleetConfig>(FLEET_FILE);
	const scenario = readJson<DemoScenario>(SCENARIO_FILE);
	const stream = new EventStream(config);
	const names = new Map<string, string>();
	const zoneNames = new Map<string, string>();
	const stepNames = {
		nameOf: (did: string) => names.get(did) ?? did,
		zoneNameOf: (space: string) => zoneNames.get(space),
	};
	const protocolLog: ProtocolLogFile | undefined =
		logFile === undefined ? undefined : openProtocolLogFile(logFile);
	let anomalies = 0;

	// Show a step on the maps and in the terminal
	const show = (step: ProtocolStep) => {
		const where = step.place === undefined ? step.kind : step.place;
		const who = step.actor === undefined ? "" : `${step.actor}: `;
		console.log(`[${where}] ${who}${step.summary}`);
		stream.send({ type: "step", step });
	};
	// Every entry of the protocol log: into the file as it is, onto the maps in words
	// On a PDS that ran rides before, the observer reads every space from the start, so it also
	// reports earlier tasks, in no fixed order. Every entry goes to the log file, but of the task
	// entries only the ride's own go onto the maps and into the count: a task first seen before the
	// ride started is an earlier one, and entries of other tasks wait until the ride's task ID is
	// known. Entries without a task (accounts, feeds) describe what this ride runs on and count
	let rideStarted = false;
	let rideTaskId: string | undefined;
	const earlierTasks = new Set<string>();
	const waiting: ProtocolLogEntry[] = [];
	// Tasks whose end the observer has logged, and who waits for the next one
	const observedEnds = new Set<string>();
	let onObservedEnd: (() => void) | undefined;
	// An entry of the ride (or without a task): counted if an anomaly, noted if the end, and shown
	// as a step
	const showEntry = (entry: ProtocolLogEntry) => {
		if (entry.type === "anomaly") {
			anomalies++;
		}
		if (entry.type === "timing" && entry.milestone === "ended") {
			observedEnds.add(entry.taskId);
			onObservedEnd?.();
		}
		const step = stepOf(entry, stepNames);
		if (step !== undefined) {
			show(step);
		}
	};
	const onProtocolLog = (entry: ProtocolLogEntry) => {
		protocolLog?.write(entry);
		if (entry.taskId !== undefined) {
			if (!rideStarted) {
				earlierTasks.add(entry.taskId);
			}
			if (earlierTasks.has(entry.taskId)) {
				return;
			}
			if (rideTaskId === undefined) {
				waiting.push(entry);
				return;
			}
			if (entry.taskId !== rideTaskId) {
				return;
			}
		}
		showEntry(entry);
	};
	// The ride's task is known: its waiting entries are shown, the others dropped
	const onRideTask = (taskId: string) => {
		rideTaskId = taskId;
		for (const entry of waiting.splice(0)) {
			if (entry.taskId === taskId) {
				showEntry(entry);
			}
		}
	};
	const reportError = (error: unknown) => console.error("Demo error:", error);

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

	// 1. The network: the coordinator (here, or its own process on a PDS) with the protocol
	//    observer, then everyone else
	const connection = await connect(network, config, {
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
				onMove: (did, position: GeoPoint) =>
					stream.send({ type: "taxiMoved", did, position }),
				onCourse: (did, points, onRoads, legEnd) =>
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
					}),
				onCall: (call) =>
					show({ at: new Date().toISOString(), kind: "call", ...call }),
				onError: reportError,
			},
			router,
		);
	} catch (error) {
		await connection.stop();
		throw error;
	}

	// 2. The scene every map starts from; the zone's name for the steps in its feed space
	const { declaration, uri } = world.zone;
	zoneNames.set(
		await feedSpaceRef(world.coordinator, uri),
		declaration.displayName,
	);
	stream.setScene(
		[
			{
				uri,
				displayName: declaration.displayName,
				coverage: declaration.coverage as Zone["coverage"],
				access: declaration.access === "private" ? "private" : "public",
			},
		],
		world.taxis.map(({ did, displayName, behavior }) => ({
			did,
			displayName,
			operatorName: world.operator.displayName,
			position: behavior.currentPosition,
		})),
	);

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
				const timer = setTimeout(resolve, deadline - Date.now());
				onObservedEnd = () => {
					clearTimeout(timer);
					resolve();
				};
			});
		}
		onObservedEnd = undefined;
		return observedEnds.has(taskId);
	};

	// 3. The ride: when the first map connects, or at once without one. Undefined when the
	//    rider's app did not request it (no road near a stop)
	const ride = async () => {
		rideStarted = true;
		const ended = await runRide(
			world,
			scenario,
			config,
			stream,
			onRideTask,
			router,
		);
		if (ended === undefined) {
			return undefined;
		}
		const observed = await untilObservedEnd(ended.taskId);
		const checked = observed
			? `anomalies on the protocol: ${anomalies}`
			: connection.observing
				? `the protocol log did not show the ride's end within ${config.observedEndWaitMs / 1000} s, so the protocol was not fully checked (anomalies so far: ${anomalies})`
				: "the protocol was not checked (no protocol log)";
		console.log(`Ride ${ended.taskId} ended: ${ended.phase}; ${checked}`);
		return { ended, observed };
	};
	if (headless) {
		const result = await ride();
		await world.stop();
		await protocolLog?.close();
		// 0: completed and checked without anomaly; 2: completed, not checked; 1: anything else,
		// a ride the rider's app did not request too
		process.exitCode =
			result === undefined ||
			result.ended.phase !== "completed" ||
			anomalies > 0
				? 1
				: result.observed
					? 0
					: 2;
		return;
	}
	let started = false;
	stream.listen(() => {
		if (started) {
			return;
		}
		started = true;
		ride().then(
			() => console.log("Press Ctrl+C to stop."),
			(error) => console.error("The ride failed:", error),
		);
	});
	console.log(
		`Waiting for the map: run the view (view/), or: curl -N http://localhost:${config.eventsPort}${config.eventsPath}`,
	);
}

// The network --network names: memory, local, or a deployment's config file
async function connect(
	network: string,
	config: DemoConfig,
	hooks: ConnectionHooks,
): Promise<DemoConnection> {
	if (network === "memory") {
		return connectInMemory(config, hooks);
	}
	const target = await pdsTargetOf(network);
	console.log(
		`On ${target.configs.identity.pdsUrl}, coordinator ${target.configs.identity.accountIdentifier}`,
	);
	return connectToPds(target, config, hooks);
}

// The value after a command-line flag, if the flag is there
function argumentAfter(flag: string): string | undefined {
	const index = process.argv.indexOf(flag);
	return index === -1 ? undefined : process.argv[index + 1];
}

// Read a JSON file relative to the repository root, where npm run demo runs
function readJson<T>(relativePath: string): T {
	return JSON.parse(
		readFileSync(path.join(process.cwd(), relativePath), "utf8"),
	) as T;
}

await main();
