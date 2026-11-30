import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { l } from "@atproto/lex";
import type { ProtocolLogEntry } from "../../../core/protocol/interfaces/internal/protocol_log.js";
import type {
	Did,
	TaskState,
} from "../../../core/protocol/interfaces/internal/types.js";
import { DEFAULT_DEMO_CONFIG } from "../../../demo/autonomous_taxi/config/demo_config.js";
import type { ProtocolStep } from "../../../demo/autonomous_taxi/demo_events.js";
import {
	type DemoScenario,
	startDemoNetwork,
} from "../../../demo/autonomous_taxi/demo_network.js";
import type { TaxiFleetConfig } from "../../../demo/autonomous_taxi/simulation/taxi_behavior.js";

// The demo's network without the event stream or the map: the scenario's ride runs through the
// coordinator, the SDK and the stand-ins until the rider sees it completed, while the coordinator's
// protocol observer logs it. Simulated time runs at 10,000 times real time (the demo uses 10), so
// the ride takes a fraction of a second.

const CONFIG_FOLDER = "demo/autonomous_taxi/config";

async function readConfig<T>(fileName: string): Promise<T> {
	const text = await readFile(
		path.join(process.cwd(), CONFIG_FOLDER, fileName),
		"utf8",
	);
	return JSON.parse(text) as T;
}

test("the scenario's ride completes through the coordinator and the SDK", async (t) => {
	const fleet = await readConfig<TaxiFleetConfig>("taxi_fleet.json");
	const scenario = await readConfig<DemoScenario>("scenario.json");
	const calls: Omit<ProtocolStep, "at" | "kind">[] = [];
	const log: ProtocolLogEntry[] = [];
	const errors: unknown[] = [];
	const world = await startDemoNetwork(
		{ ...fleet, timeScale: 10_000, tickMs: 5 },
		scenario,
		DEFAULT_DEMO_CONFIG,
		new Map<Did, string>(),
		{
			onMove: () => {},
			onCall: (call) => calls.push(call),
			onProtocolLog: (entry) => log.push(entry),
			onError: (error) => errors.push(error),
		},
	);
	t.after(() => world.stop());

	// Onboarding went through the coordinator's calls
	assert.deepEqual(
		calls.map(({ summary }) => summary),
		[
			"registered as operator: pendingPayment",
			"registered again after its payment: active",
			...fleet.vehicles.map(
				({ displayName }) => `enrolled ${displayName} as its agent`,
			),
			"registered as requester: active",
		],
	);

	// The rider's request: the handle ends on its own once the final progress is in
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
	const completed = new Promise<TaskState>((resolve) =>
		task.onState((state) => {
			if (state.phase === "completed") {
				resolve(state);
			}
		}),
	);
	const progress: string[] = [];
	task.onProgress(({ status }) => progress.push(status));

	const { assignedAgent } = await completed;
	assert.ok(world.taxis.some(({ did }) => did === assignedAgent));
	assert.equal(progress.at(-1), "completed");
	assert.deepEqual(errors, []);

	// The protocol log saw every step of the task, in order, and nothing that breaks a rule
	assert.deepEqual(
		log.filter((entry) => entry.type === "anomaly"),
		[],
	);
	assert.deepEqual(
		log.flatMap((entry) =>
			entry.type === "timing" && entry.taskId === task.taskId
				? [entry.milestone]
				: [],
		),
		[
			"requested",
			"dispatched",
			"firstAnswer",
			"collected",
			"assigned",
			"ended",
		],
	);
});
