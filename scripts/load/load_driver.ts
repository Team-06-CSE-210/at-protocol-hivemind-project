import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import {
	installNativeCrypto,
	NATIVE_CRYPTO_NOTE,
} from "../../core/protocol/communication/native_crypto.js";
import type { ProtocolLogEntry } from "../../core/protocol/interfaces/internal/protocol_log.js";
import { isEndPhase } from "../../core/protocol/interfaces/internal/task_phases.js";
import type { Did } from "../../core/protocol/interfaces/internal/types.js";
import { feedSpaceRef } from "../../core/protocol/protocol_config/space_definition.js";
import { DEFAULT_DEMO_CONFIG } from "../../demo/autonomous_taxi/config/demo_config.js";
import { CoordinatorView } from "../../demo/autonomous_taxi/coordinator_view.js";
import { Crowd } from "../../demo/autonomous_taxi/crowd.js";
import {
	connectInMemory,
	connectToPds,
	type DemoConnection,
	pdsTargetOf,
} from "../../demo/autonomous_taxi/demo_connection.js";
import {
	type DemoScenario,
	startDemoNetwork,
} from "../../demo/autonomous_taxi/demo_network.js";
import { EventStream } from "../../demo/autonomous_taxi/event_stream.js";
import { stepOf } from "../../demo/autonomous_taxi/protocol_steps.js";
import {
	type SpawnZonesConfig,
	scaledFleet,
	seededRandom,
	weightedZones,
} from "../../demo/autonomous_taxi/simulation/scaled_fleet.js";
import type { TaxiFleetConfig } from "../../demo/autonomous_taxi/simulation/taxi_behavior.js";
import { taxiColorOf } from "../../demo/autonomous_taxi/zone_colors.js";
import { StandInRouter } from "./load_scenario.js";

// Load test of the taxi demo (not part of the demo): the demo runner's work as run_demo.ts does
// it (participants, protocol log in words, coordinator view, event stream with a map connected),
// at a chosen size, with a crowd of riders (crowd.ts) who ask for rides one after another.
// Measures the process (CPU, event loop, memory) every few seconds and the time each task needs
// per step, as the protocol log and the riders see it. Taxis route along a stand-in route service
// that answers at once (load_scenario.ts), so no route service's limits get in the way.
//
//   node dist/scripts/load/load_driver.js --taxis 50 --riders 20 --seconds 120
//     [--network memory|local] [--think 30] [--viewers 1] [--label before] [--out file]
//     [--own-routes] [--cruise]
//
// run_pds.sh runs it on a local PDS with the coordinator as its own process, as on the server,
// and summarizes where the time goes (profile_summary.py).

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Arguments
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

function argument(flag: string, fallback: string): string {
	const index = process.argv.indexOf(flag);
	return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
}

const TAXIS = Number(argument("--taxis", "50"));
const RIDERS = Number(argument("--riders", "20"));
const SECONDS = Number(argument("--seconds", "120"));
const NETWORK = argument("--network", "memory");
// Mean real seconds a rider waits between the end of one request and the next
const THINK_SECONDS = Number(argument("--think", "30"));
const VIEWERS = Number(argument("--viewers", "1"));
const LABEL = argument("--label", "run");
const OUT = argument("--out", `load-results/${LABEL}.json`);
const SAMPLE_MS = 5_000;
// How long the driver waits for the participants to stop once the results are written
const STOP_WAIT_MS = 10_000;
const EVENTS_PORT = Number(argument("--port", "18787"));
// The taxis treat the stand-in route service as one of their own: every offer priced along the
// roads at once, no second step (ADR-023)
const OWN_ROUTES = process.argv.includes("--own-routes");
// The free taxis drive their rounds, as with the demo's page; else they stand, as headless
const CRUISE = process.argv.includes("--cruise");

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Measurements
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const counters = {
	moves: 0,
	courses: 0,
	events: 0,
	sseBytes: 0,
	logEntries: 0,
	steps: 0,
	anomalies: 0,
	errors: 0,
	requests: 0,
	assigned: 0,
	completed: 0,
	noOffers: 0,
	otherEnds: 0,
};
const errorSamples: string[] = [];
// Per task: ms since the request at each milestone the observer logged
const milestones = new Map<string, Record<string, number>>();
// Rider side: ms from writing the request to the assignment, and to the end
const riderAssignedMs: number[] = [];
const riderEndedMs: number[] = [];

function percentile(values: number[], share: number): number | undefined {
	if (values.length === 0) {
		return undefined;
	}
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
}

function summary(values: number[]) {
	return {
		count: values.length,
		p50: percentile(values, 0.5),
		p90: percentile(values, 0.9),
		p99: percentile(values, 0.99),
		max: values.length === 0 ? undefined : Math.max(...values),
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Run
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

async function main(): Promise<void> {
	if (installNativeCrypto()) {
		console.error(NATIVE_CRYPTO_NOTE);
	}
	const config = { ...DEFAULT_DEMO_CONFIG, eventsPort: EVENTS_PORT };
	const random = seededRandom(42);
	const baseFleet = readJson<TaxiFleetConfig>(
		"demo/autonomous_taxi/config/taxi_fleet.json",
	);
	const baseScenario = readJson<DemoScenario>(
		"demo/autonomous_taxi/config/scenario.json",
	);
	// Taxis and riders where the demo at scale puts them (config/spawn_zones.json). The stand-in's
	// roads are straight lines, so riders may ask from any point of their zone
	const spawn = readJson<SpawnZonesConfig>(
		"demo/autonomous_taxi/config/spawn_zones.json",
	);
	const { fleet, scenario } = scaledFleet(
		baseFleet,
		baseScenario,
		TAXIS,
		weightedZones(baseScenario, spawn.taxis),
		random,
	);
	const router = new StandInRouter(OWN_ROUTES);
	const setupStartedAt = performance.now();

	// The runner's per-entry work: words for the terminal and the page, the coordinator view
	const stream = new EventStream(config, fleet.timeScale, {
		currency: "USD",
		monthlyFeePerAgentMinor: 0,
		includedAssignmentsPerAgent: 0,
		feePerThousandExtraAssignmentsMinor: 0,
	});
	const send: EventStream["send"] = (event) => {
		counters.events++;
		stream.send(event);
	};
	const names = new Map<string, string>();
	const zoneBySpace = new Map<string, string>();
	const stepNames = {
		nameOf: (did: string) => names.get(did) ?? did,
		zoneNameOf: (space: string) => zoneBySpace.get(space),
	};
	let nextStepId = 0;
	let world: Awaited<ReturnType<typeof startDemoNetwork>> | undefined;
	const coordinatorView = new CoordinatorView({
		zoneOfSpace: (space) => zoneBySpace.get(space),
		// As run_demo.ts: the crowd's tasks stay off the page
		onTask: (task) => {
			if (!crowd?.owns(task.taskId)) {
				send({ type: "coordinatorTask", task });
			}
		},
		onAssignment: () => {},
		onTaxiStatus: (did, status) => {
			send({ type: "taxiStatus", did, status });
			crowd?.noteTaxiStatus(did, status);
		},
		onRideOver: (taskId, agent) =>
			world?.taxis.find(({ did }) => did === agent)?.behavior.endRide(taskId),
	});
	let crowd: Crowd | undefined;
	const onProtocolLog = (entry: ProtocolLogEntry) => {
		counters.logEntries++;
		if (entry.type === "anomaly") {
			counters.anomalies++;
		}
		if (entry.type === "timing") {
			const task = milestones.get(entry.taskId) ?? {};
			task[entry.milestone] = entry.sinceRequestMs;
			if (entry.phase !== undefined && entry.milestone === "ended") {
				task[`ended:${entry.phase}`] = entry.sinceRequestMs;
			}
			milestones.set(entry.taskId, task);
		}
		coordinatorView.observe(entry);
		// As run_demo.ts: the crowd's rides stay off the page
		crowd?.observe(entry);
		if (entry.taskId !== undefined && crowd?.owns(entry.taskId)) {
			return;
		}
		const step = stepOf(entry, stepNames);
		if (step !== undefined) {
			counters.steps++;
			const shown = { id: nextStepId++, ...step };
			console.log(`[${shown.place ?? shown.kind}] ${shown.summary}`);
			send({ type: "step", step: shown });
		}
	};
	const onError = (error: unknown) => {
		counters.errors++;
		if (errorSamples.length < 20) {
			errorSamples.push(String(error).slice(0, 300));
		}
	};

	// 1. The network and the demo's participants
	const connection: DemoConnection =
		NETWORK === "memory"
			? await connectInMemory(config, { onProtocolLog, onError })
			: await connectToPds(
					{
						...(await pdsTargetOf(NETWORK, {
							demoPds: process.argv.includes("--demo-pds"),
						})),
						// As the runner with a crowd: the protocol log leaves out the offer intake
						followOfferIntake: RIDERS === 0,
					},
					config,
					{
						onProtocolLog,
						onError,
						onNote: (note) => console.error(note),
					},
				);
	world = await startDemoNetwork(
		connection,
		fleet,
		scenario,
		names as Map<Did, string>,
		{
			onMove: (did, position) => {
				counters.moves++;
				stream.moveTaxi(did, position);
			},
			onCourse: (did, points, onRoads, legEnd) => {
				counters.courses++;
				send({
					type: "taxiCourse",
					did,
					...(points.length === 0
						? {}
						: { course: { points, onRoads, legEnd } }),
				});
			},
			onCall: () => {},
			onError,
		},
		router,
	);
	for (const feed of world.feeds) {
		zoneBySpace.set(
			await feedSpaceRef(world.coordinator, feed.uri),
			feed.declaration.displayName,
		);
	}
	const colorOf = taxiColorOf(
		world.feeds,
		world.operators,
		DEFAULT_DEMO_CONFIG.operatorShades,
	);
	stream.setScene({
		zones: [],
		operators: [],
		taxis: world.taxis.map(
			({ did, displayName, operator, vehicle, behavior }) => ({
				did,
				displayName,
				operatorDid: operator,
				operatorName: operator,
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
	});

	// 2. The map: viewers that follow the event stream and count what reaches them, all in one
	//    session, as a signed-in page follows it (no sign-in here)
	const viewerSession = "load-viewers";
	stream.openSession(viewerSession, "Load viewers", {
		pickup: scenario.rider.pickup,
		dropoff: scenario.rider.dropoff,
	});
	stream.listen(
		{
			has: (session) => session === viewerSession,
			signIn: async () => {
				throw new Error("The load test signs no one in");
			},
			signOut: async () => {},
			onPage: () => {},
		},
		async () => {},
	);
	for (let viewer = 0; viewer < VIEWERS; viewer++) {
		httpGet(
			`http://localhost:${EVENTS_PORT}${config.eventsPath}`,
			{ headers: { cookie: `${config.sessionCookie}=${viewerSession}` } },
			(response) => {
				response.on("data", (chunk: Buffer) => {
					counters.sseBytes += chunk.length;
				});
			},
		);
	}

	// 3. The riders: the demo's crowd, measured from each request's write
	crowd = new Crowd(
		{
			riders: RIDERS,
			pauseMs: THINK_SECONDS * 1000,
			zones: weightedZones(scenario, spawn.riders),
			seed: 1_000,
		},
		{
			onRequested: () => {
				counters.requests++;
			},
			onAssigned: (_taskId, sinceRequestMs) => {
				counters.assigned++;
				riderAssignedMs.push(sinceRequestMs);
			},
			onState: (_taskId, state, sinceRequestMs) => {
				if (isEndPhase(state.phase)) {
					riderEndedMs.push(sinceRequestMs);
					if (state.phase === "completed") {
						counters.completed++;
					} else if (state.phase === "noOffers") {
						counters.noOffers++;
					} else {
						counters.otherEnds++;
					}
				}
			},
			// As run_demo.ts: the map draws the riders who wait at their pickups
			onWaiting: (riders) => send({ type: "crowdRiders", riders }),
			onError,
		},
	);
	await crowd.setUp(connection, world.coordinator);
	const setupMs = performance.now() - setupStartedAt;
	console.error(
		`set up ${world.taxis.length} taxis and ${RIDERS} riders in ${Math.round(setupMs)} ms`,
	);

	// 4. Measure while the riders ask for rides
	const delay = monitorEventLoopDelay({ resolution: 10 });
	delay.enable();
	const samples: unknown[] = [];
	let lastCpu = process.cpuUsage();
	let lastElu = performance.eventLoopUtilization();
	let lastAt = performance.now();
	const startedAt = performance.now();
	const sampler = setInterval(() => {
		const now = performance.now();
		const cpu = process.cpuUsage(lastCpu);
		const elu = performance.eventLoopUtilization(lastElu);
		const memory = process.memoryUsage();
		samples.push({
			atSeconds: Math.round((now - startedAt) / 1000),
			cpuCores: (cpu.user + cpu.system) / 1000 / (now - lastAt),
			eventLoopUtilization: elu.utilization,
			eventLoopDelayP99Ms: delay.percentile(99) / 1e6,
			eventLoopDelayMaxMs: delay.max / 1e6,
			rssMb: Math.round(memory.rss / 1e6),
			heapMb: Math.round(memory.heapUsed / 1e6),
			...counters,
		});
		delay.reset();
		lastCpu = process.cpuUsage();
		lastElu = performance.eventLoopUtilization();
		lastAt = now;
	}, SAMPLE_MS);

	crowd.start();
	if (CRUISE) {
		for (const { behavior } of world.taxis) {
			behavior.startCruising();
		}
	}

	await sleep(SECONDS * 1000);
	clearInterval(sampler);
	delay.disable();

	// 5. The results: every sample, the steps' times and the riders' view
	const byMilestone: Record<string, number[]> = {};
	for (const task of milestones.values()) {
		for (const [milestone, ms] of Object.entries(task)) {
			byMilestone[milestone] ??= [];
			byMilestone[milestone].push(ms);
		}
	}
	const result = {
		label: LABEL,
		network: NETWORK,
		taxis: world.taxis.length,
		riders: RIDERS,
		seconds: SECONDS,
		thinkSeconds: THINK_SECONDS,
		viewers: VIEWERS,
		setupMs: Math.round(setupMs),
		ownRoutes: OWN_ROUTES,
		cruise: CRUISE,
		routeRequests: router.requests,
		counters,
		errorSamples,
		milestones: Object.fromEntries(
			Object.entries(byMilestone).map(([name, values]) => [
				name,
				summary(values),
			]),
		),
		rider: {
			assignedMs: summary(riderAssignedMs),
			endedMs: summary(riderEndedMs),
		},
		samples,
	};
	mkdirSync(path.dirname(OUT), { recursive: true });
	writeFileSync(OUT, JSON.stringify(result, null, "\t"));
	console.error(`wrote ${OUT}`);
	// The results are written: stopping hundreds of participants can take minutes, so it gets
	// STOP_WAIT_MS
	void crowd.stop();
	stream.close();
	await Promise.race([world.stop().catch(() => {}), sleep(STOP_WAIT_MS)]);
	process.exit(0);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJson<T>(relativePath: string): T {
	return JSON.parse(
		readFileSync(path.join(process.cwd(), relativePath), "utf8"),
	) as T;
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
