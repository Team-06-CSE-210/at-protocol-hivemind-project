import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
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
import { HivemindRequester } from "../../hivemind_sdk/hivemind_requester.js";
import {
	DEFAULT_DEMO_CONFIG,
	type DemoConfig,
	type DemoSize,
} from "./config/demo_config.js";
import { CoordinatorView } from "./coordinator_view.js";
import { Crowd } from "./crowd.js";
import {
	type CommandContext,
	changeTimeScale,
	runCommand,
} from "./demo_commands.js";
import {
	type ConnectionHooks,
	connectInMemory,
	connectToPds,
	type DemoConnection,
	pdsTargetOf,
	untilPdsAnswers,
} from "./demo_connection.js";
import type {
	Coverage,
	GeoPoint,
	MapRider,
	Operator,
	Ride,
	RiderPlaces,
	TaxiStatus,
	Zone,
} from "./demo_events.js";
import {
	type DemoCall,
	type DemoFeed,
	type DemoNetwork,
	type DemoScenario,
	parksWhenShared,
	startDemoNetwork,
} from "./demo_network.js";
import { type CommandHandler, EventStream } from "./event_stream.js";
import { placeNamerOf } from "./place_names.js";
import { RepeatedStates, type StepDraft, stepOf } from "./protocol_steps.js";
import { RequestMonitor, type RequestOutcome } from "./request_monitor.js";
import { RideFees } from "./ride_fees.js";
import { RiderApp } from "./rider_app.js";
import { RoadCells } from "./simulation/road_cells.js";
import {
	OsrmRoadRouter,
	routeServiceOf,
	straightLineDistance,
} from "./simulation/road_routes.js";
import {
	covers,
	destinationFrom,
	drawZone,
	rideFrom,
	type SpawnZonesConfig,
	scaledFleet,
	seededRandom,
	startsOnRoads,
	weightedZones,
} from "./simulation/scaled_fleet.js";
import type { TaxiFleetConfig } from "./simulation/taxi_behavior.js";
import { scaledIntervalMs, timingPercent } from "./simulation/time_scale.js";
import {
	SignInRefusal,
	type UserHooks,
	UserSessions,
} from "./user_sessions.js";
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
// The accounts of the people's riders: demo-u- and random hex, one new account per sign-in
const PERSON_ACCOUNT_PREFIX = "demo-u-";
const PERSON_ACCOUNT_BYTES = 5;

// A person signed in: their rider's account and app
interface Person {
	did: Did;
	displayName: string;
	app: RiderApp;
}
type Hooks = UserHooks<Person>;
const TAXIS_VARIABLE = "HIVEMIND_DEMO_TAXIS";
const CROWD_VARIABLE = "HIVEMIND_DEMO_CROWD";
// How long a stopping runner signs people out before it ends anyway: a little less than Docker
// waits before it kills the process (deploy/docker-compose.yml, stop_grace_period)
const STOP_LIMIT_MS = 15_000;
// Waits before the coordinator is asked again to follow a new speed, after it could not be asked
// (ADR-020); a newer speed takes over from them
const SPEED_RETRY_DELAYS_MS = [1_000, 5_000, 15_000];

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
	// environment (deploy/demo.env); neither in a headless run, which plays one ride and so does
	// not read the size's name either
	const size = headless ? undefined : sizeFrom(config);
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
	// What operators pay Hivemind: a share of every completed ride's fare. The page shows each
	// operator's tally of this run
	const stream = new EventStream(config, fleet.timeScale, {
		currency: config.rideFee.currency,
		rideFeePercent: config.rideFee.percent,
	});
	// The completed rides of this run by taxi, and the operators as the page shows them
	const rideFees = new RideFees(config.rideFee.percent);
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
	// The people's riders by DID, each with the session it belongs to, and the tasks of each
	// session (from the request on), the newest
	const sessionOfRider = new Map<string, string>();
	const taskOwners = new Map<string, string>();
	const ownTask = (taskId: string, session: string) => {
		taskOwners.set(taskId, session);
		if (taskOwners.size > config.maxTasksRemembered) {
			const [oldest] = taskOwners.keys();
			taskOwners.delete(oldest);
		}
	};

	// Show a step in the terminal, and on the pages it is for: a person's own (a call made for
	// them, or a step of their task) on theirs, a step without a task on every page; a step of a
	// task no one here asked for on none
	const show = (draft: StepDraft, session?: string) => {
		const step = { id: nextStepId++, ...draft };
		const where = step.place === undefined ? step.kind : step.place;
		const who = step.actor === undefined ? "" : `${step.actor}: `;
		console.log(`[${where}] ${who}${step.summary}`);
		const owner =
			session ??
			(step.taskId === undefined ? undefined : taskOwners.get(step.taskId));
		if (owner !== undefined) {
			stream.sendTo(owner, { type: "step", step });
		} else if (step.taskId === undefined) {
			stream.send({ type: "step", step });
		}
	};
	const showCall = (call: DemoCall, session?: string) =>
		show(
			{
				at: new Date().toISOString(),
				kind: "call",
				category: "setup",
				...call,
			},
			session,
		);
	// What each taxi does, as its records show it; a taxi not in here is free
	const taxiStatuses = new Map<string, TaxiStatus>();
	// How the requests go, per assignment round, for the page's Info tab. Counted once the
	// coordinator's rounds are known (step 2b); no request is decided before
	const monitor = new RequestMonitor(config.monitor);
	let noteOutcome: (outcome: RequestOutcome) => void = () => {};
	const coordinatorView = new CoordinatorView({
		zoneOfSpace: (space) => zoneBySpace.get(space),
		// The crowd's tasks only count (crowd stats); a person's page shows their own
		onTask: (task) => {
			const owner = taskOwners.get(task.taskId);
			if (owner !== undefined) {
				stream.sendTo(owner, { type: "coordinatorTask", task });
			}
		},
		onOutcome: (outcome) => noteOutcome(outcome),
		// One more ride, with Hivemind's share of its fare, on the tally of the taxi's operator
		onRideCompleted: (agent, fareMinor) => {
			rideFees.add(agent, fareMinor);
			operators = operators.map((operator) =>
				operator.taxiDids.includes(agent)
					? { ...operator, invoice: rideFees.invoiceOf(operator.taxiDids) }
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
		// A request one of the people's riders wrote makes its task theirs, from its first entry
		if (
			entry.type === "record" &&
			entry.place === "requestIntake" &&
			entry.taskId !== undefined
		) {
			const owner = sessionOfRider.get(entry.author);
			if (owner !== undefined) {
				ownTask(entry.taskId, owner);
			}
		}
		// The crowd's rides only count; each page follows its own rider's step by step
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
	// Places on the roads the demo knows: the taxis' starts and the roads their courses took. The
	// crowd's rides and each person's first places are drawn from them (road_cells.ts)
	const knownRoads = new RoadCells();

	// The route service the taxis and the rider's app share: one pace for all their requests
	const routing = routeServiceOf(config.roadRouting, process.env);
	const router =
		routing === undefined
			? undefined
			: new OsrmRoadRouter(routing.service, {
					...(routing.accessToken === undefined
						? {}
						: { accessToken: routing.accessToken }),
					onError: routeErrorReporter(),
				});
	console.log(
		routing === undefined
			? "Routes: none, taxis drive in straight lines"
			: `Routes: ${routing.service.name}${routing.service.baseUrlVariable === undefined ? "" : ` at ${routing.service.baseUrl}`}`,
	);

	// 0. With the page: the stream listens while the runner starts. People sign in once the demo
	//    runs, each with a rider of their own (user_sessions.ts; setUpPerson, below), and until
	//    then a sign-in says how far the runner is
	const totalTaxis = fleet.vehicles.length;
	let setup = {
		taxisReady: 0,
		taxis: totalTaxis,
		ridersReady: 0,
		riders: crowdRiders,
	};
	const starting = () =>
		`The demo is still starting: ${setup.taxisReady} of ${setup.taxis} taxis are ready`;
	let setUpPerson: Hooks["setUp"] | undefined;
	let tearDownPerson: Hooks["tearDown"] = async () => {};
	let onPersonCommand: CommandHandler | undefined;
	let presenceChanged = () => {};
	const sessions = new UserSessions<Person>(
		config.users,
		UserSessions.credentialsFrom(process.env),
		{
			setUp: async (session, name) => {
				if (setUpPerson === undefined) {
					throw new SignInRefusal(503, starting());
				}
				return setUpPerson(session, name);
			},
			tearDown: (session) => tearDownPerson(session),
			busy: ({ app }) => app.placesLocked,
			onPresent: () => presenceChanged(),
			onEnded: (session, reason) => stream.closeSession(session, reason),
			onError: reportError,
		},
	);
	// Stopping (docker compose stop or restart, a deploy, Ctrl+C): no one signs in any more and
	// everyone is signed out as a sign-out does it, their rides cancelled and their accounts
	// deleted, then the process ends. A second signal ends it at once
	if (!headless) {
		let stopping = false;
		const stop = (signal: NodeJS.Signals) => {
			if (stopping) {
				process.exit(1);
			}
			stopping = true;
			console.log(`${signal}: signing everyone out before stopping`);
			setTimeout(() => {
				console.log("Not everyone was signed out in time: stopping anyway");
				process.exit(1);
			}, STOP_LIMIT_MS).unref();
			sessions
				.close(
					"The demo is restarting, so you were signed out. Sign in again in a minute.",
				)
				.catch(reportError)
				.finally(() => {
					stream.close();
					process.exit(0);
				});
		};
		process.on("SIGTERM", stop);
		process.on("SIGINT", stop);
	}
	if (!headless) {
		stream.send({ type: "setup", setup });
		stream.listen(sessions, async (command, session) => {
			if (onPersonCommand === undefined) {
				throw new Error(starting());
			}
			await onPersonCommand(command, session);
		});
		console.log(
			`Starting: the page signs in at http://localhost:${config.eventsPort}${config.sessionPath}${UserSessions.credentialsFrom(process.env).password === undefined ? " (no DEMO_PASSWORD: anyone may sign in)" : ""}`,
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
					// Roads for the crowd's rides and the people's first places
					if (onRoads) {
						knownRoads.note(points);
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

	// 1b. The coordinator's rounds and answer windows keep their simulated length at every speed
	//     (ADR-020): set now for the speed the demo starts at, which also undoes a scale an earlier
	//     run left, and again whenever a new speed takes effect (followSpeed). Where they cannot
	//     follow (on a PDS without the coordinator's password, or a coordinator without the
	//     procedure), the speed stays the fleet's
	let roundIntervalMs = connection.assignmentIntervalMs;
	let speedFollows = connection.setTimingScale !== undefined;
	// Each change asks once, and again after SPEED_RETRY_DELAYS_MS if it fails (retry), until a
	// newer change takes over; only the latest change's answer sets the round interval
	let latestSpeed = 0;
	const followSpeed = async (timeScale: number, retry = true) => {
		const setTimingScale = connection.setTimingScale;
		if (setTimingScale === undefined) {
			return;
		}
		const change = ++latestSpeed;
		const percent = timingPercent(timeScale, fleet.timeScale);
		const delays = retry ? SPEED_RETRY_DELAYS_MS : [];
		for (let attempt = 0; ; attempt++) {
			try {
				const intervalMs = await setTimingScale(percent);
				if (change === latestSpeed) {
					roundIntervalMs = intervalMs;
				}
				return;
			} catch (error) {
				if (attempt >= delays.length || change !== latestSpeed) {
					throw error;
				}
			}
			await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
			if (change !== latestSpeed) {
				return;
			}
		}
	};
	if (speedFollows) {
		try {
			// At the start a coordinator that cannot follow is told at once
			await followSpeed(stream.timeScale, false);
		} catch (error) {
			console.log(
				`The coordinator's timings cannot follow the speed (${error instanceof Error ? error.message : String(error)}): the speed stays ${fleet.timeScale}x`,
			);
			speedFollows = false;
		}
	} else {
		console.log(
			`The coordinator's timings cannot follow the speed without its password: the speed stays ${fleet.timeScale}x`,
		);
	}
	if (!speedFollows) {
		stream.fixTimeScale(stream.timeScale);
	}
	// While many people share the demo, this speed
	const sharedSpeed = speedFollows ? config.sharedTimeScale : stream.timeScale;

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
			invoice: rideFees.invoiceOf(taxiDids),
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
		timeScale: fleet.timeScale,
		...(routing === undefined ? {} : { routing: routing.service.name }),
	});

	// 2b. The monitor's steps are the coordinator's assignment rounds, which run at the multiples
	//     of their length since 1970; without rounds, steps of its own length. The page hears of
	//     every new round, also one in which nothing was decided, and soon after an outcome
	const monitorStepMs = () =>
		roundIntervalMs > 0 ? roundIntervalMs : config.monitor.stepMs;
	const sendMonitor = () =>
		stream.send({
			type: "monitor",
			monitor: monitor.view(Date.now(), monitorStepMs()),
		});
	// An outcome reaches the page within sendDelayMs, together with those that follow it
	let monitorSoon = false;
	noteOutcome = (outcome) => {
		monitor.note(outcome, Date.now(), monitorStepMs());
		if (monitorSoon) {
			return;
		}
		monitorSoon = true;
		setTimeout(() => {
			monitorSoon = false;
			sendMonitor();
		}, config.monitor.sendDelayMs).unref();
	};
	const followRounds = () => {
		const next = nextRoundAt(new Date(), monitorStepMs()).getTime();
		setTimeout(() => {
			sendMonitor();
			followRounds();
		}, next - Date.now()).unref();
	};
	sendMonitor();
	followRounds();

	// The taxis start on roads (the added ones were put there): the first roads the demo knows
	knownRoads.note(fleet.vehicles.map(({ start }) => start));

	// The crowd: its riders register, then ask for rides in the public zones until the end
	if (crowdRiders > 0) {
		crowd = new Crowd(
			{
				riders: crowdRiders,
				pauseMs: config.crowdPauseMs,
				zones: weightedZones(scenario, spawn.riders),
				// With a route service, rides go between places on the roads the demo knows
				...(router === undefined ? {} : { roads: knownRoads }),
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

	// The address near a person's pickup or dropoff, for their page: looked up now and whenever
	// they move the place; dropped if the place has moved again meanwhile
	const placeNamer = placeNamerOf(config.placeNames, process.env, reportError);
	const namePlace = (session: string, place: "pickup" | "dropoff") => {
		const point = stream.riderPlacesOf(session)?.[place];
		if (point === undefined) {
			return;
		}
		placeNamer.nameOf(point).then((address) => {
			const places = stream.riderPlacesOf(session);
			if (places === undefined || places[place] !== point) {
				return;
			}
			const shown = address ?? NO_ADDRESS;
			stream.sendTo(session, {
				type: "riderPlaces",
				places:
					place === "pickup"
						? { ...places, pickupAddress: shown }
						: { ...places, dropoffAddress: shown },
			});
		}, reportError);
	};

	// Where the free taxi nearest to a person's pickup is, of those a request of their rider could
	// reach: of an active operator, serving a zone that covers the pickup and the rider may post
	// to, and within the distance the taxi picks up from by its own first look (the straight line
	// times roadDistanceFactor).
	// Nearest as the crow flies; how long it needs along the roads the route service tells
	const nearestFreeTaxi = (
		session: string,
		pickup: GeoPoint,
	): GeoPoint | undefined => {
		const reachable = new Set(
			world.operators
				.filter(
					({ did }) =>
						operators.find((operator) => operator.did === did)?.status ===
						"active",
				)
				.map(({ did }) => did),
		);
		// The zones whose taxis a request from this pickup reaches
		const servingZones = new Set(
			world.feeds
				.filter(
					({ uri, declaration }) =>
						stream.riderMayPost(session, uri) &&
						covers(declaration.coverage as Coverage, pickup),
				)
				.map(({ rkey }) => rkey),
		);
		let nearest: GeoPoint | undefined;
		let nearestMeters = Number.POSITIVE_INFINITY;
		for (const { did, operator, vehicle, behavior } of world.taxis) {
			if (
				(taxiStatuses.get(did) ?? "idle") !== "idle" ||
				!reachable.has(operator) ||
				vehicle.homeZone === undefined ||
				!servingZones.has(vehicle.homeZone)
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

	// Where a taxi would stop for a person's places, how long the drive between them is and how
	// long the nearest free taxi needs to the pickup, for their page: asked whenever a place moves
	// (the road one place is reached by depends on the other) and after a ride (the taxis are
	// elsewhere); dropped if a place has moved again meanwhile. All from one route request: the
	// second call is answered from the first one's road check
	const suggestRoadside = (session: string, app: RiderApp) => {
		const asked = stream.riderPlacesOf(session);
		if (asked === undefined) {
			return;
		}
		const lookAhead = async () => {
			const nearest = nearestFreeTaxi(session, asked.pickup);
			const roadside = await app.roadsideOf(asked, nearest);
			const trip = await app.tripOf(asked);
			const places = stream.riderPlacesOf(session);
			if (
				places === undefined ||
				places.pickup !== asked.pickup ||
				places.dropoff !== asked.dropoff
			) {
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
			stream.sendTo(session, {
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
	if (!headless) {
		// With the page, the free taxis drive their rounds; headless they stand, so the run
		// asks the route service only for its ride
		for (const { behavior } of world.taxis) {
			behavior.startCruising();
		}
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

	// 3. Headless: the scenario's rider requests the scenario's ride at once, then the end
	if (headless) {
		const rider = new RiderApp(world.rider.client, config, router, {
			onRequesting: () => {
				requested = true;
			},
			onRide: () => {},
			onRefused: (reason) => console.log(`[rider app] ${reason}`),
		});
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

	// 4. With the page: every person who signs in gets a rider of their own, a new account, and
	//    first places drawn as the crowd's rides are (a zone by the riders' shares, a place on a
	//    known road, a destination 1 to 15 km away that a zone covering both serves), so the people
	//    spread over the map. After a ride the taxis are elsewhere: the wait is looked at again
	const riderZones = weightedZones(scenario, spawn.riders);
	const firstPlaces = (): RiderPlaces =>
		rideFrom(
			drawZone(riderZones, Math.random),
			riderZones,
			Math.random,
			router === undefined ? undefined : knownRoads,
		) ?? { pickup, dropoff };
	// A person got out of the taxi: at their destination, or on the way (Exit ride: they cancelled
	// with the taxi on the ride, which stops it where it is). Their next ride starts where they got
	// out, to a destination drawn as the first one was (else back to where they came from), so the
	// map shows them where the taxi left them
	const gotOut = (session: string, ride: Ride) => {
		const pickup =
			ride.phase === "completed"
				? (ride.riderDropoff ?? ride.dropoff)
				: ride.phase === "cancelled" && ride.progress === "inProgress"
					? world.taxis.find(({ did }) => did === ride.assignedAgent)?.behavior
							.currentPosition
					: undefined;
		if (pickup === undefined) {
			return;
		}
		const dropoff =
			destinationFrom(
				pickup,
				riderZones,
				Math.random,
				router === undefined ? undefined : knownRoads,
			) ??
			stream.riderPlacesOf(session)?.pickup ??
			pickup;
		stream.sendTo(session, {
			type: "riderPlaces",
			places: { pickup, dropoff },
		});
		namePlace(session, "pickup");
		namePlace(session, "dropoff");
	};
	const followRide = (session: string, app: RiderApp, ended: Promise<Ride>) =>
		ended
			.then((ride) => {
				gotOut(session, ride);
				return report(ride);
			})
			.then(() => suggestRoadside(session, app))
			.catch((error) => console.error("The ride failed:", error));
	setUpPerson = async (session, name) => {
		const account = await connection.participant(
			`${PERSON_ACCOUNT_PREFIX}${randomBytes(PERSON_ACCOUNT_BYTES).toString("hex")}`,
		);
		names.set(account.did, name);
		const client = new HivemindRequester({
			gateway: account.gateway,
			coordinator: world.coordinator,
		});
		// An account whose registration failed is deleted again: the sign-in fails, and a new
		// one would make another
		let registration: Awaited<ReturnType<HivemindRequester["register"]>>;
		try {
			registration = await client.register();
		} catch (error) {
			names.delete(account.did);
			await connection
				.removeParticipant(account.did)
				.catch((cleanup) => reportError(cleanup));
			throw error;
		}
		stream.openSession(session, name, firstPlaces());
		sessionOfRider.set(account.did, session);
		showCall(
			{
				place: "coordinator call",
				actor: name,
				summary: `registered as requester: ${registration.status}`,
			},
			session,
		);
		const app: RiderApp = new RiderApp(client, config, router, {
			onRequesting: () => {
				requested = true;
			},
			onRide: (ride) => {
				ownTask(ride.taskId, session);
				stream.sendTo(session, { type: "ride", ride });
			},
			onRefused: (reason) => {
				console.log(`[${name}] ${reason}`);
				stream.sendTo(session, { type: "rideRefused", reason });
			},
		});
		namePlace(session, "pickup");
		namePlace(session, "dropoff");
		suggestRoadside(session, app);
		console.log(`Signed in: ${name} (${sessions.all.length + 1} signed in)`);
		return { did: account.did, displayName: name, app };
	};
	// A session ended: a ride under way is cancelled, and the rider's account deleted
	tearDownPerson = async ({ rider: { did, displayName, app } }) => {
		await app.leave().catch(reportError);
		sessionOfRider.delete(did);
		const deleted = await connection.removeParticipant(did);
		console.log(
			`Signed out: ${displayName}${deleted ? ", account deleted" : " (the account stays: no PDS_ADMIN_PASSWORD)"}`,
		);
	};

	// The settings everyone shares, locked while many people use the demo
	let shared = false;
	const lockedReason = (people: number) =>
		`Locked while ${people} people use the demo, at ${sharedSpeed}x`;
	const scheduled = new Map<string, ReturnType<typeof setTimeout>>();
	const context: CommandContext = {
		world,
		stream,
		get limits() {
			return stream.limits;
		},
		onCall: showCall,
		onOperatorStatus: (did: string, status: string) => {
			operators = operators.map((operator) =>
				operator.did === did ? { ...operator, status } : operator,
			);
			const operator = operators.find((candidate) => candidate.did === did);
			if (operator !== undefined) {
				stream.send({ type: "operator", operator });
			}
		},
		// The coordinator's rounds run at the multiples of its interval since 1970 (ADR-012); on a
		// PDS that is the deployment config's, stretched with the speed (ADR-020). Without rounds a
		// new speed applies at once
		nextRoundAt: () =>
			roundIntervalMs > 0
				? nextRoundAt(new Date(), roundIntervalMs)
				: new Date(),
		followSpeed: (timeScale) => {
			followSpeed(timeScale).catch(reportError);
		},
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
		locked: () => (shared ? lockedReason(sessions.present) : undefined),
	};

	// Who is present: every change goes to the pages at once. Once it has settled
	// (presenceSettleMs), sharedFrom people or more share the demo: the crowd stops asking (its
	// riders finish their rides), the free taxis park in their zones (with a route service of
	// the deployment's own they keep cruising, parksWhenShared), the time scale goes to
	// sharedTimeScale at the next round, and the settings everyone shares are locked. Fewer, and
	// the crowd asks again, the taxis cruise, and the settings open
	const taxisPark = parksWhenShared(router);
	let settling: ReturnType<typeof setTimeout> | undefined;
	const sendPresence = () => {
		const people = sessions.present;
		stream.send({
			type: "presence",
			presence: {
				people,
				shared,
				...(shared ? { lockedReason: lockedReason(people) } : {}),
			},
		});
	};
	const settlePresence = () => {
		const nowShared = sessions.present >= config.sharedFrom;
		if (nowShared !== shared) {
			shared = nowShared;
			console.log(
				shared
					? `${sessions.present} people present: no crowd, taxis ${taxisPark ? "park" : "keep cruising"}, ${sharedSpeed}x, settings locked`
					: `${sessions.present} present: the crowd asks again, taxis cruise, settings open`,
			);
			if (shared) {
				crowd?.stopAsking();
				if (taxisPark) {
					for (const { behavior } of world.taxis) {
						behavior.park();
					}
				}
				// Also when a speed one person chose is still to come at the next round: the
				// shared speed takes its place
				if (stream.timeScale !== sharedSpeed || scheduled.has("timeScale")) {
					changeTimeScale(context, sharedSpeed);
				}
			} else {
				crowd?.start();
				// Taxis that kept cruising are on their rounds already
				if (taxisPark) {
					for (const { behavior } of world.taxis) {
						behavior.startCruising();
					}
				}
			}
		}
		sendPresence();
	};
	presenceChanged = () => {
		sendPresence();
		clearTimeout(settling);
		settling = setTimeout(settlePresence, config.presenceSettleMs);
	};
	sendPresence();

	// The people's riders on the map, every ridersSyncMs if they changed: where each person present
	// waits (their pickup, or their ride's until the taxi has them on board), never a destination
	let lastRiders = "";
	const syncRiders = () => {
		const riders: MapRider[] = [];
		for (const { id, name, pages, rider } of sessions.all) {
			const places = stream.riderPlacesOf(id);
			if (pages === 0 || places === undefined) {
				continue;
			}
			const ride = rider.app.currentRide;
			if (ride === undefined) {
				riders.push({ name, pickup: places.pickup });
			} else if (ride.progress !== "inProgress") {
				riders.push({
					name,
					pickup: ride.riderPickup ?? ride.pickup,
					...(ride.assignedAgent === undefined
						? {}
						: { taxi: ride.assignedAgent }),
				});
			}
		}
		const json = JSON.stringify(riders);
		if (json !== lastRiders) {
			lastRiders = json;
			stream.send({ type: "riders", riders });
		}
	};
	setInterval(syncRiders, config.ridersSyncMs).unref();

	// A person's command, as their rider and for their page
	onPersonCommand = async (command, session) => {
		const person = sessions.get(session);
		if (person === undefined) {
			throw new Error("Sign in first");
		}
		const { app } = person.rider;
		await runCommand(command, context, {
			session,
			rider: person.rider,
			onRequest: () => sessions.touch(session),
			onPlaceMoved: (place) => {
				namePlace(session, place);
				suggestRoadside(session, app);
			},
			onRide: (ended) => followRide(session, app, ended as Promise<Ride>),
			onRiderAllowed: (zoneUri, allowed) =>
				stream.setRiderAllowed(session, zoneUri, allowed),
		});
	};
	sessions.start();
	stream.markReady();
	console.log(
		`Ready: run the demo page (view/), sign in and request rides there. Press Ctrl+C to stop.`,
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
	// The PDS may still be starting, as in a deploy, where it starts with the runner: wait for it
	// to answer instead of ending, which Docker would answer with ever longer waits
	for (const pdsUrl of new Set([
		target.configs.identity.pdsUrl,
		target.accountsPdsUrl ?? target.configs.identity.pdsUrl,
	])) {
		await untilPdsAnswers(pdsUrl, config.pdsWait);
	}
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

// Reports the route service's failures: the first at once, then at most one line every
// ROUTE_ERROR_REPORT_MS with how many there were since. A service of one's own is asked for every
// offer, so one that is down would otherwise fill the log with a line per offer
const ROUTE_ERROR_REPORT_MS = 10_000;
function routeErrorReporter(): (error: unknown) => void {
	let reportedAt = Number.NEGATIVE_INFINITY;
	let unreported = 0;
	return (error) => {
		unreported++;
		if (Date.now() - reportedAt < ROUTE_ERROR_REPORT_MS) {
			return;
		}
		console.error(
			`Route service (taxis drive in straight lines; ${unreported} failed):`,
			error,
		);
		reportedAt = Date.now();
		unreported = 0;
	};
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
