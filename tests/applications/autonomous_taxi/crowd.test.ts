import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProtocolLogEntry } from "../../../core/protocol/interfaces/internal/protocol_log.js";
import type { Did } from "../../../core/protocol/interfaces/internal/types.js";
import { DEFAULT_DEMO_CONFIG } from "../../../demo/autonomous_taxi/config/demo_config.js";
import { Crowd } from "../../../demo/autonomous_taxi/crowd.js";
import { connectInMemory } from "../../../demo/autonomous_taxi/demo_connection.js";
import type {
	CrowdRider,
	CrowdStats,
} from "../../../demo/autonomous_taxi/demo_events.js";
import {
	type DemoScenario,
	startDemoNetwork,
} from "../../../demo/autonomous_taxi/demo_network.js";
import {
	scaledFleet,
	seededRandom,
	weightedZones,
} from "../../../demo/autonomous_taxi/simulation/scaled_fleet.js";
import type { TaxiFleetConfig } from "../../../demo/autonomous_taxi/simulation/taxi_behavior.js";
import { readDemoConfig } from "./scenario_ride.js";

// The crowd of riders (crowd.ts) on the in-memory network: each rider asks for rides one after
// another, and the runner can tell their tasks from the page rider's from each task's first entry
// in the protocol log. Simulated time runs at 10,000 times real time, so rides take a moment.

// The rides the test waits for before it checks, one of them completed, and for how long at most
const RIDES = 4;
const WAIT_MS = 20_000;

test("the crowd's riders ride one after another, and every entry of their tasks is known as the crowd's", async (t) => {
	const configured = {
		fleet: await readDemoConfig<TaxiFleetConfig>("taxi_fleet.json"),
		scenario: await readDemoConfig<DemoScenario>("scenario.json"),
	};
	// Downtown and central San Diego only: the riders' rides stay within the taxis' reach
	const city = [
		{ zone: "downtown", parts: 1 },
		{ zone: "central-san-diego", parts: 2 },
	];
	const { fleet, scenario } = scaledFleet(
		configured.fleet,
		configured.scenario,
		24,
		weightedZones(configured.scenario, city),
		seededRandom(1),
	);
	const errors: unknown[] = [];
	// For each task: whether the crowd knew it as its own at each of its entries, as they came
	const knownAtEntry = new Map<string, boolean[]>();
	let crowd: Crowd | undefined;
	const onProtocolLog = (entry: ProtocolLogEntry) => {
		crowd?.observe(entry);
		if (entry.taskId !== undefined) {
			const known = knownAtEntry.get(entry.taskId) ?? [];
			known.push(crowd?.owns(entry.taskId) ?? false);
			knownAtEntry.set(entry.taskId, known);
		}
	};
	const connection = await connectInMemory(
		{ ...DEFAULT_DEMO_CONFIG, assignmentIntervalMs: 200 },
		{ onProtocolLog, onError: (error) => errors.push(error) },
	);
	const world = await startDemoNetwork(
		connection,
		{ ...fleet, timeScale: 10_000, tickMs: 5 },
		scenario,
		new Map<Did, string>(),
		{
			onMove: () => {},
			onCall: () => {},
			onError: (error) => errors.push(error),
		},
	);
	t.after(() => world.stop());

	let stats: CrowdStats | undefined;
	// The riders who waited at their pickups, as the crowd last told; and whether one waited for
	// a taxi assigned to them
	let waiting: CrowdRider[] = [];
	let waitedForTaxi = false;
	const ready: number[] = [];
	const ended = new Promise<void>((resolve) => {
		crowd = new Crowd(
			{
				riders: 3,
				pauseMs: 10,
				zones: weightedZones(scenario, city),
				seed: 11,
			},
			{
				onStats: (changed) => {
					stats = changed;
					if (
						changed.completed > 0 &&
						changed.completed + changed.noOffers + changed.otherEnds >= RIDES
					) {
						resolve();
					}
				},
				onWaiting: (riders) => {
					waiting = riders;
					waitedForTaxi ||= riders.some(({ taxi }) => taxi !== undefined);
				},
				onError: (error) => errors.push(error),
			},
		);
	});
	const timeout = new Promise<void>((resolve) => setTimeout(resolve, WAIT_MS));
	await crowd?.setUp(connection, world.coordinator, (count) =>
		ready.push(count),
	);
	assert.deepEqual(ready, [1, 2, 3]);
	crowd?.start();
	await Promise.race([ended, timeout]);
	await crowd?.stop();

	assert.deepEqual(errors, []);
	assert.ok(stats !== undefined);
	assert.equal(stats.riders, 3);
	assert.ok(
		stats.completed + stats.noOffers + stats.otherEnds >= RIDES,
		JSON.stringify(stats),
	);
	assert.ok(stats.completed > 0, JSON.stringify(stats));
	assert.ok(stats.requests >= stats.assigned);
	assert.ok(stats.assigned >= stats.completed);
	// A rider waited at the pickup for the taxi assigned to them; once the crowd stopped, nobody
	// waits any more
	assert.ok(waitedForTaxi);
	assert.deepEqual(waiting, []);
	// Each task of the crowd was known as the crowd's from its first entry on, the request record,
	// before the rider learned its id: no entry of a crowd ride reaches the page
	const crowdTasks = [...knownAtEntry].filter(([taskId]) =>
		crowd?.owns(taskId),
	);
	assert.ok(crowdTasks.length >= stats.requests);
	for (const [taskId, known] of crowdTasks) {
		assert.ok(
			known.every(Boolean),
			`${taskId}: an entry came before the crowd knew it`,
		);
	}
});
