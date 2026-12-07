import assert from "node:assert/strict";
import { test } from "node:test";
import type { Coverage } from "../../../demo/autonomous_taxi/demo_events.js";
import {
	checkAccountNames,
	type DemoScenario,
} from "../../../demo/autonomous_taxi/demo_network.js";
import { straightLineDistance } from "../../../demo/autonomous_taxi/simulation/road_routes.js";
import {
	covers,
	publicCoverages,
	rideIn,
	scaledFleet,
	seededRandom,
} from "../../../demo/autonomous_taxi/simulation/scaled_fleet.js";
import type { TaxiFleetConfig } from "../../../demo/autonomous_taxi/simulation/taxi_behavior.js";
import { readDemoConfig } from "./scenario_ride.js";

// The demo at another size (--taxis, --crowd): the fleet grown from the scenario's vehicles, and
// the crowd's random rides inside a zone.

const SQUARE: Coverage = {
	$type: "com.hivemind-network.defs#geoPolygon",
	points: [
		{ latE7: 327_000_000, lonE7: -1_172_000_000 },
		{ latE7: 327_000_000, lonE7: -1_171_000_000 },
		{ latE7: 328_000_000, lonE7: -1_171_000_000 },
		{ latE7: 328_000_000, lonE7: -1_172_000_000 },
	],
};

async function demoConfigs() {
	return {
		fleet: await readDemoConfig<TaxiFleetConfig>("taxi_fleet.json"),
		scenario: await readDemoConfig<DemoScenario>("scenario.json"),
	};
}

test("a grown fleet keeps the scenario's vehicles and the campus's, and adds copies inside their operator's zones", async () => {
	const { fleet, scenario } = await demoConfigs();

	const scaled = scaledFleet(fleet, scenario, 60, seededRandom(1));

	// About the size asked for: each public operator's share is rounded
	const count = scaled.fleet.vehicles.length;
	assert.ok(count >= 58 && count <= 62, `${count} taxis`);
	const ids = scaled.fleet.vehicles.map(({ id }) => id);
	assert.equal(new Set(ids).size, ids.length);
	// The configured vehicles stay as they are; the campus's operator gets no copies
	for (const vehicle of fleet.vehicles) {
		assert.deepEqual(
			scaled.fleet.vehicles.find(({ id }) => id === vehicle.id),
			vehicle,
		);
	}
	const triton = scaled.scenario.operators.find(
		({ name }) => name === "op-triton",
	);
	assert.deepEqual(triton?.vehicles, ["triton-1", "triton-2"]);
	// A copy is named after its operator's vehicles and starts in one of the operator's zones
	const zones = new Map(
		scenario.feedOwners.flatMap(({ feeds }) =>
			feeds.map(({ rkey, declaration }) => [
				rkey,
				declaration.coverage as Coverage,
			]),
		),
	);
	const pacific = scaled.scenario.operators.find(
		({ name }) => name === "op-pacific",
	);
	assert.ok(pacific !== undefined && pacific.vehicles.length > 5);
	const copy = scaled.fleet.vehicles.find(({ id }) => id === "pacific-6");
	assert.equal(copy?.displayName, "Pacific Van 6");
	for (const operator of scaled.scenario.operators) {
		const own = new Set(
			scenario.operators.find(({ name }) => name === operator.name)?.vehicles,
		);
		for (const id of operator.vehicles.filter((id) => !own.has(id))) {
			const vehicle = scaled.fleet.vehicles.find(
				(candidate) => candidate.id === id,
			);
			assert.ok(
				vehicle !== undefined &&
					operator.feeds.some((rkey) =>
						covers(zones.get(rkey) as Coverage, vehicle.start),
					),
				`${id} starts outside its operator's zones`,
			);
		}
	}
	// Every account still fits in a PDS handle
	assert.doesNotThrow(() => checkAccountNames(scaled.fleet, scaled.scenario));
});

test("the same seed grows the same fleet, so runs of one size compare", async () => {
	const { fleet, scenario } = await demoConfigs();

	assert.deepEqual(
		scaledFleet(fleet, scenario, 40, seededRandom(3)),
		scaledFleet(fleet, scenario, 40, seededRandom(3)),
	);
});

test("a ride of the crowd lies inside its zone, 1 to 6 km long", () => {
	const random = seededRandom(5);
	for (let ride = 0; ride < 50; ride++) {
		const { pickup, dropoff } = rideIn(SQUARE, random);
		assert.ok(covers(SQUARE, pickup) && covers(SQUARE, dropoff));
		const meters = straightLineDistance(pickup, dropoff);
		assert.ok(meters >= 1_000 && meters <= 6_000, `${meters} m`);
	}
});

test("with places on the roads known, a ride goes between two of them", () => {
	const random = seededRandom(9);
	const places = [
		{ latE7: 327_100_000, lonE7: -1_171_900_000 },
		{ latE7: 327_300_000, lonE7: -1_171_900_000 },
		{ latE7: 327_500_000, lonE7: -1_171_900_000 },
		// Outside the zone: never a stop
		{ latE7: 329_000_000, lonE7: -1_171_900_000 },
	];

	for (let ride = 0; ride < 20; ride++) {
		const { pickup, dropoff } = rideIn(SQUARE, random, places);
		assert.ok(places.slice(0, 3).includes(pickup));
		assert.ok(places.slice(0, 3).includes(dropoff));
		assert.notEqual(pickup, dropoff);
	}
});

test("the crowd asks for rides in the public zones only", async () => {
	const { scenario } = await demoConfigs();

	assert.equal(publicCoverages(scenario).length, 3);
});
