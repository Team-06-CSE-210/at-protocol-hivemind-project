import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DEMO_CONFIG } from "../../../demo/autonomous_taxi/config/demo_config.js";
import { connectInMemory } from "../../../demo/autonomous_taxi/demo_connection.js";
import {
	checkAccountNames,
	cruiseRoundsOf,
	type DemoScenario,
	parksWhenShared,
} from "../../../demo/autonomous_taxi/demo_network.js";
import type { TaxiFleetConfig } from "../../../demo/autonomous_taxi/simulation/taxi_behavior.js";
import {
	callsByTaxi,
	dispatchesOf,
	expectedCalls,
	milestonesOf,
	readDemoConfig,
	runScenarioRide,
} from "./scenario_ride.js";

// The demo on the in-memory network, without the event stream or the map: the scenario's ride runs
// through the coordinator, the SDK and the payment stand-in until the rider sees it completed,
// while the coordinator's protocol observer logs it. Simulated time runs at 10,000 times real time
// (the demo uses 10), so the ride takes a fraction of a second.

test("the scenario's ride completes through the coordinator and the SDK", async (t) => {
	const ride = await runScenarioRide(
		t,
		// Short assignment rounds, so the ride does not wait for the demo's 10 s ones
		(hooks) =>
			connectInMemory(
				{ ...DEFAULT_DEMO_CONFIG, assignmentIntervalMs: 200 },
				hooks,
			),
		{ timeScale: 10_000, tickMs: 5 },
	);

	// Onboarding went through the coordinator's calls, with the payment stand-in
	assert.deepEqual(
		callsByTaxi(ride),
		expectedCalls(ride, { paymentFirst: true }),
	);

	// The pickup lies in three public zones, but the drop-off leaves downtown, which like every
	// public zone takes only rides that stay inside it (coversWholeTask): the call for offers went
	// to the other two
	assert.equal(dispatchesOf(ride), 2);

	// A taxi of the fleet carried the ride out, and the rider saw its final report
	assert.ok(ride.taxis.includes(ride.completed.assignedAgent as never));
	assert.equal(ride.progress.at(-1), "completed");
	assert.deepEqual(ride.errors, []);

	// The protocol log saw every step of the task, in order, and nothing that breaks a rule
	assert.deepEqual(
		ride.log.filter((entry) => entry.type === "anomaly"),
		[],
	);
	assert.deepEqual(milestonesOf(ride), [
		"requested",
		"dispatched",
		"firstAnswer",
		"collected",
		"assigned",
		"ended",
	]);
});

test("every demo account fits in a PDS handle, and a longer one is refused", async () => {
	const fleet = await readDemoConfig<TaxiFleetConfig>("taxi_fleet.json");
	const scenario = await readDemoConfig<DemoScenario>("scenario.json");
	assert.doesNotThrow(() => checkAccountNames(fleet, scenario));

	const [first, ...rest] = scenario.operators;
	const tooLong: DemoScenario = {
		...scenario,
		operators: [{ ...first, name: "operator-pacific" }, ...rest],
	};
	assert.throws(
		() => checkAccountNames(fleet, tooLong),
		/demo-operator-pacific/,
	);
});

test("free taxis' rounds are rationed only for a route service that limits its requests", () => {
	const cruise = {
		radiusMeters: 1_200,
		tickMs: 500,
		speedFactor: 0.5,
		maxRounds: 60,
	};
	assert.equal(cruiseRoundsOf({ cruise }, { unmetered: false }), 60);
	assert.equal(cruiseRoundsOf({ cruise }, {}), 60);
	assert.equal(cruiseRoundsOf({ cruise }, undefined), 60);
	assert.equal(
		cruiseRoundsOf({ cruise }, { unmetered: true }),
		Number.POSITIVE_INFINITY,
	);
	// No cruising: no rounds, whatever the service
	assert.equal(cruiseRoundsOf({}, { unmetered: true }), 0);
});

test("while people share the demo, free taxis park only for a route service that limits its requests", () => {
	assert.equal(parksWhenShared({ unmetered: false }), true);
	assert.equal(parksWhenShared({}), true);
	// No route service: the taxis stand anyway
	assert.equal(parksWhenShared(undefined), true);
	assert.equal(parksWhenShared({ unmetered: true }), false);
});
