import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import { l } from "@atproto/lex";
import type { ProtocolLogEntry } from "../../../core/protocol/interfaces/internal/protocol_log.js";
import { isEndPhase } from "../../../core/protocol/interfaces/internal/task_phases.js";
import type {
	Did,
	TaskState,
} from "../../../core/protocol/interfaces/internal/types.js";
import type {
	ConnectionHooks,
	DemoConnection,
} from "../../../demo/autonomous_taxi/demo_connection.js";
import type { ProtocolStep } from "../../../demo/autonomous_taxi/demo_events.js";
import {
	type DemoNetwork,
	type DemoScenario,
	startDemoNetwork,
} from "../../../demo/autonomous_taxi/demo_network.js";
import type { TaxiFleetConfig } from "../../../demo/autonomous_taxi/simulation/taxi_behavior.js";

// The demo scenario's ride, without the event stream or the map, on any connection: in memory
// (demo_network.test.ts) and on a PDS (tests/e2e/one_ride.test.ts). The rider requests the ride
// and follows it until the assigned taxi's final report; the caller checks what it needs.

const CONFIG_FOLDER = "demo/autonomous_taxi/config";

// How long the helper waits for the observer to log the ride's end after the rider saw it
const OBSERVED_END_WAIT_MS = 10_000;

export async function readDemoConfig<T>(fileName: string): Promise<T> {
	const text = await readFile(
		path.join(process.cwd(), CONFIG_FOLDER, fileName),
		"utf8",
	);
	return JSON.parse(text) as T;
}

export interface ScenarioRide {
	scenario: DemoScenario;
	fleet: TaxiFleetConfig;
	// The calls the participants made while they were set up, in order
	calls: Array<Omit<ProtocolStep, "at" | "kind">>;
	// The protocol log, and every background failure
	log: ProtocolLogEntry[];
	errors: unknown[];
	taxis: Did[];
	taskId: string;
	// The task's state once completed, and the progress statuses the rider saw
	completed: TaskState;
	progress: string[];
}

// Simulated time runs at timeScale times real time; tickMs is the taxis' simulation step
export async function runScenarioRide(
	t: TestContext,
	connect: (hooks: ConnectionHooks) => Promise<DemoConnection>,
	simulation: { timeScale: number; tickMs: number },
): Promise<ScenarioRide> {
	const fleet = await readDemoConfig<TaxiFleetConfig>("taxi_fleet.json");
	const scenario = await readDemoConfig<DemoScenario>("scenario.json");
	const calls: ScenarioRide["calls"] = [];
	const log: ProtocolLogEntry[] = [];
	const errors: unknown[] = [];

	// 1. The connection and everyone on it
	const connection = await connect({
		onProtocolLog: (entry) => log.push(entry),
		onError: (error) => errors.push(error),
	});
	// A failed setup stops the connection here; afterwards world.stop() does
	let world: DemoNetwork;
	try {
		world = await startDemoNetwork(
			connection,
			{ ...fleet, ...simulation },
			scenario,
			new Map<Did, string>(),
			{
				onMove: () => {},
				onCall: (call) => calls.push(call),
				onError: (error) => errors.push(error),
			},
		);
	} catch (error) {
		await connection.stop();
		throw error;
	}
	t.after(() => world.stop());

	// 2. The rider's request; the handle ends on its own once the final progress is in
	const { pickup, dropoff, passengers } = scenario.rider;
	const task = await world.rider.client.request(
		l.asUnknown$TypedObject({
			$type: "com.hivemind-network.mobility.ride#request",
			pickup,
			dropoff,
			passengers,
		}),
	);
	t.after(() => task.close());
	// The ride is over with the completed state and the agent's last progress; the two are
	// separate writers, so either can arrive first
	const progress: string[] = [];
	const completed = await new Promise<TaskState>((resolve, reject) => {
		let state: TaskState | undefined;
		const check = () => {
			if (state?.phase === "completed" && progress.at(-1) === "completed") {
				resolve(state);
			}
		};
		task.onProgress(({ status }) => {
			progress.push(status);
			check();
		});
		task.onState((changed) => {
			state = changed;
			if (isEndPhase(changed.phase) && changed.phase !== "completed") {
				reject(new Error(`The ride ended in ${changed.phase}`));
			}
			check();
		});
	});
	assert.ok(completed.assignedAgent !== undefined);

	// 3. The observer reads the spaces on its own schedule, so its log can trail the rider
	const deadline = Date.now() + OBSERVED_END_WAIT_MS;
	while (
		connection.observing &&
		!log.some(
			(entry) =>
				entry.type === "timing" &&
				entry.taskId === task.taskId &&
				entry.milestone === "ended",
		) &&
		Date.now() < deadline
	) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return {
		scenario,
		fleet,
		calls,
		log,
		errors,
		taxis: world.taxis.map(({ did }) => did),
		taskId: task.taskId,
		completed,
		progress,
	};
}

// The task's timings in the protocol log, in order
export function milestonesOf(ride: ScenarioRide): string[] {
	return ride.log.flatMap((entry) =>
		entry.type === "timing" && entry.taskId === ride.taskId
			? [entry.milestone]
			: [],
	);
}
