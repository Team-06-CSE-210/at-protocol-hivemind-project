import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	Coverage,
	GeoPoint,
} from "../../../demo/autonomous_taxi/demo_events.js";
import {
	checkAccountNames,
	type DemoScenario,
	ownZoneOf,
} from "../../../demo/autonomous_taxi/demo_network.js";
import { RoadCells } from "../../../demo/autonomous_taxi/simulation/road_cells.js";
import {
	NO_ROAD,
	type RoadRoute,
	type RoadRouter,
	straightLineDistance,
} from "../../../demo/autonomous_taxi/simulation/road_routes.js";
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
} from "../../../demo/autonomous_taxi/simulation/scaled_fleet.js";
import type { TaxiFleetConfig } from "../../../demo/autonomous_taxi/simulation/taxi_behavior.js";
import { readDemoConfig } from "./scenario_ride.js";

// The demo at another size (--taxis, --crowd): the fleet grown from the scenario's vehicles into
// the zones of config/spawn_zones.json by their shares, the added taxis put on roads, and the
// crowd's random rides inside a zone.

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
		spawn: await readDemoConfig<SpawnZonesConfig>("spawn_zones.json"),
	};
}

function coveragesOf(scenario: DemoScenario): Map<string, Coverage> {
	return new Map(
		scenario.feedOwners.flatMap(({ feeds }) =>
			feeds.map(({ rkey, declaration }) => [
				rkey,
				declaration.coverage as Coverage,
			]),
		),
	);
}

test("spawn_zones.json gives the added taxis and the riders their zones' shares", async () => {
	const { scenario, spawn } = await demoConfigs();

	const shares = (list: SpawnZonesConfig["taxis"]) =>
		Object.fromEntries(
			weightedZones(scenario, list).map(({ rkey, share }) => [rkey, share]),
		);
	assert.deepEqual(shares(spawn.taxis), {
		"san-diego-county": 5 / 8,
		"central-san-diego": 2 / 8,
		downtown: 1 / 8,
	});
	assert.deepEqual(shares(spawn.riders), {
		"central-san-diego": 2 / 5,
		"san-diego-county": 2 / 5,
		downtown: 1 / 5,
	});
	// A zone the scenario has no public feed for, or one without parts, is refused at start
	assert.throws(() =>
		weightedZones(scenario, [{ zone: "ucsd-campus", parts: 1 }]),
	);
	assert.throws(() => weightedZones(scenario, [{ zone: "nowhere", parts: 1 }]));
	assert.throws(() =>
		weightedZones(scenario, [{ zone: "downtown", parts: 0 }]),
	);
});

test("zones are drawn by their shares", async () => {
	const { scenario, spawn } = await demoConfigs();
	const zones = weightedZones(scenario, spawn.riders);
	const random = seededRandom(4);

	const counts = new Map<string, number>();
	for (let draw = 0; draw < 10_000; draw++) {
		const { rkey } = drawZone(zones, random);
		counts.set(rkey, (counts.get(rkey) ?? 0) + 1);
	}
	for (const { rkey, share } of zones) {
		const drawn = (counts.get(rkey) ?? 0) / 10_000;
		assert.ok(Math.abs(drawn - share) < 0.02, `${rkey}: ${drawn}`);
	}
});

test("a grown fleet keeps every configured vehicle and adds copies to the zones by their shares", async () => {
	const { fleet, scenario, spawn } = await demoConfigs();
	const zones = weightedZones(scenario, spawn.taxis);

	const scaled = scaledFleet(fleet, scenario, 100, zones, seededRandom(1));

	// About the size asked for: each zone's share is rounded
	const count = scaled.fleet.vehicles.length;
	assert.ok(count >= 98 && count <= 102, `${count} taxis`);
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
	// The copies: 5 of 8 in the county, 2 in central San Diego, 1 downtown; each starts in its
	// zone, cruises there, and belongs to an operator that serves it
	const coverages = coveragesOf(scenario);
	const added = scaled.fleet.vehicles.filter(({ id }) =>
		scaled.copies.includes(id),
	);
	assert.equal(added.length, count - fleet.vehicles.length);
	const inZone = (zone: string) =>
		added.filter(({ homeZone }) => homeZone === zone).length / added.length;
	assert.ok(Math.abs(inZone("san-diego-county") - 5 / 8) < 0.02);
	assert.ok(Math.abs(inZone("central-san-diego") - 2 / 8) < 0.02);
	assert.ok(Math.abs(inZone("downtown") - 1 / 8) < 0.02);
	for (const vehicle of added) {
		assert.ok(vehicle.homeZone !== undefined);
		// The fares of the zone it serves, whichever operator's vehicle it copies
		assert.deepEqual(vehicle.pricing, fleet.pricingByZone?.[vehicle.homeZone]);
		assert.ok(
			covers(coverages.get(vehicle.homeZone) as Coverage, vehicle.start),
			`${vehicle.id} starts outside ${vehicle.homeZone}`,
		);
		const operator = scaled.scenario.operators.find(({ vehicles }) =>
			vehicles.includes(vehicle.id),
		);
		assert.ok(operator?.feeds.includes(vehicle.homeZone));
	}
	// A zone with two operators gets copies of both, in turn
	const operatorsOf = (zone: string) =>
		new Set(
			added
				.filter(({ homeZone }) => homeZone === zone)
				.map(
					({ id }) =>
						scaled.scenario.operators.find(({ vehicles }) =>
							vehicles.includes(id),
						)?.name,
				),
		);
	assert.deepEqual(
		operatorsOf("central-san-diego"),
		new Set(["operator", "op-harbor"]),
	);
	assert.deepEqual(
		operatorsOf("san-diego-county"),
		new Set(["op-pacific", "op-mesa"]),
	);
	assert.deepEqual(operatorsOf("downtown"), new Set(["operator"]));
	const copy = scaled.fleet.vehicles.find(({ id }) => id === "pacific-6");
	assert.equal(copy?.displayName, "Pacific Van 6");
	assert.equal(copy?.homeZone, "san-diego-county");
	// Every account still fits in a PDS handle
	assert.doesNotThrow(() => checkAccountNames(scaled.fleet, scaled.scenario));
});

test("fares fall to each zone's in turn as rides grow longer: downtown, central, then the county", async () => {
	const { fleet, scenario } = await demoConfigs();
	const tiers = fleet.pricingByZone ?? {};
	// Per km of a ride at about 40 km/h (1.5 min a km), as the taxis price it
	const fareAt = (zone: string, kilometers: number) => {
		const { baseFareMinor, perKilometerMinor, perMinuteMinor } = tiers[zone];
		return (
			baseFareMinor + kilometers * (perKilometerMinor + 1.5 * perMinuteMinor)
		);
	};
	const cheapestAt = (kilometers: number) =>
		["downtown", "central-san-diego", "san-diego-county"].reduce(
			(best, zone) =>
				fareAt(zone, kilometers) < fareAt(best, kilometers) ? zone : best,
		);
	assert.equal(cheapestAt(3), "downtown");
	assert.equal(cheapestAt(8), "central-san-diego");
	assert.equal(cheapestAt(20), "san-diego-county");
	// The tiers cross at 5 km and at 12 km
	assert.equal(fareAt("downtown", 5), fareAt("central-san-diego", 5));
	assert.equal(fareAt("central-san-diego", 12), fareAt("san-diego-county", 12));
	// Away from the crossings a zone's own taxis are cheaper by enough to outweigh a taxi of
	// another zone a few minutes nearer (the price is 40 % of a ride's rank): at least a quarter
	// on a short ride, a tenth on a middling one, a sixth on a long one
	const cheaperBy = (zone: string, other: string, kilometers: number) =>
		1 - fareAt(zone, kilometers) / fareAt(other, kilometers);
	assert.ok(cheaperBy("downtown", "central-san-diego", 2) >= 0.25);
	assert.ok(cheaperBy("central-san-diego", "downtown", 8.5) >= 0.1);
	assert.ok(cheaperBy("central-san-diego", "san-diego-county", 8.5) >= 0.1);
	assert.ok(cheaperBy("san-diego-county", "central-san-diego", 25) >= 1 / 6);

	// Each configured vehicle carries the fares of the zone it serves (its colour's), as the added
	// ones do; the campus shuttles are free
	const coverages = coveragesOf(scenario);
	for (const operator of scenario.operators) {
		const feeds = operator.feeds.map((rkey) => ({
			rkey,
			declaration: { coverage: coverages.get(rkey) as Coverage },
		}));
		for (const id of operator.vehicles) {
			const vehicle = fleet.vehicles.find((candidate) => candidate.id === id);
			assert.ok(vehicle !== undefined);
			const zone = ownZoneOf(vehicle, feeds as never)?.rkey as string;
			assert.deepEqual(
				vehicle.pricing,
				tiers[zone] ?? {
					currency: "USD",
					baseFareMinor: 0,
					perKilometerMinor: 0,
					perMinuteMinor: 0,
				},
				id,
			);
		}
	}
});

test("a cut fleet keeps each public operator's first vehicles, and the campus's", async () => {
	const { fleet, scenario, spawn } = await demoConfigs();

	const scaled = scaledFleet(
		fleet,
		scenario,
		6,
		weightedZones(scenario, spawn.taxis),
		seededRandom(1),
	);

	assert.deepEqual(scaled.copies, []);
	assert.deepEqual(
		scaled.scenario.operators.map(({ vehicles }) => vehicles),
		[
			["hivemind-1"],
			["pacific-1"],
			["harbor-1"],
			["mesa-1"],
			["triton-1", "triton-2"],
		],
	);
	assert.equal(scaled.fleet.vehicles.length, 6);
});

test("the same seed grows the same fleet, so runs of one size compare", async () => {
	const { fleet, scenario, spawn } = await demoConfigs();
	const zones = weightedZones(scenario, spawn.taxis);

	assert.deepEqual(
		scaledFleet(fleet, scenario, 40, zones, seededRandom(3)),
		scaledFleet(fleet, scenario, 40, zones, seededRandom(3)),
	);
});

// A county-sized square, 0.4 degrees a side, and a smaller one in its south-west corner
const COUNTY: Coverage = {
	$type: "com.hivemind-network.defs#geoPolygon",
	points: [
		{ latE7: 327_000_000, lonE7: -1_172_000_000 },
		{ latE7: 327_000_000, lonE7: -1_168_000_000 },
		{ latE7: 331_000_000, lonE7: -1_168_000_000 },
		{ latE7: 331_000_000, lonE7: -1_172_000_000 },
	],
};
const COUNTY_ZONE = { rkey: "county", coverage: COUNTY, share: 0.5 };
const SQUARE_ZONE = { rkey: "square", coverage: SQUARE, share: 0.5 };

test("a ride of the crowd starts in its zone and ends 1 to 15 km away in a zone covering both", () => {
	const random = seededRandom(5);
	const zones = [SQUARE_ZONE, COUNTY_ZONE];
	let leftTheSquare = false;
	for (let ride = 0; ride < 100; ride++) {
		const found = rideFrom(SQUARE_ZONE, zones, random);
		assert.ok(found !== undefined);
		const { pickup, dropoff } = found;
		assert.ok(covers(SQUARE, pickup));
		assert.ok(covers(COUNTY, dropoff));
		leftTheSquare ||= !covers(SQUARE, dropoff);
		const meters = straightLineDistance(pickup, dropoff);
		assert.ok(meters >= 1_000 && meters <= 15_000, `${meters} m`);
	}
	// The county covers the pickup too, so some rides end outside the square
	assert.ok(leftTheSquare);
});

test("a ride ends only where a zone that covers its pickup reaches", () => {
	const random = seededRandom(6);
	for (let ride = 0; ride < 50; ride++) {
		const found = rideFrom(SQUARE_ZONE, [SQUARE_ZONE], random);
		assert.ok(found !== undefined);
		assert.ok(covers(SQUARE, found.dropoff));
	}
});

test("a next ride from where the last ended goes 1 to 15 km to where a zone covering that place reaches", () => {
	const random = seededRandom(11);
	const from = { latE7: 327_500_000, lonE7: -1_171_500_000 };
	for (let ride = 0; ride < 50; ride++) {
		const dropoff = destinationFrom(from, [SQUARE_ZONE], random);
		assert.ok(dropoff !== undefined);
		assert.ok(covers(SQUARE, dropoff));
		const meters = straightLineDistance(from, dropoff);
		assert.ok(meters >= 1_000 && meters <= 15_000, `${meters} m`);
	}
	// No zone covers a place out at sea: nowhere to go from there
	assert.equal(
		destinationFrom(
			{ latE7: 320_000_000, lonE7: -1_180_000_000 },
			[SQUARE_ZONE],
			random,
		),
		undefined,
	);
});

test("with known roads, a ride goes between known places; none before one fits", () => {
	const random = seededRandom(9);
	const roads = new RoadCells();
	assert.equal(rideFrom(SQUARE_ZONE, [COUNTY_ZONE], random, roads), undefined);

	// Places along a road from the square to the county's middle
	const places = Array.from({ length: 200 }, (_, index) => ({
		latE7: 327_050_000 + index * 15_000,
		lonE7: -1_171_950_000 + index * 15_000,
	}));
	roads.note(places);
	const known = new Set(places.map(({ latE7, lonE7 }) => `${latE7},${lonE7}`));
	for (let ride = 0; ride < 30; ride++) {
		const found = rideFrom(SQUARE_ZONE, [COUNTY_ZONE], random, roads);
		assert.ok(found !== undefined);
		for (const end of [found.pickup, found.dropoff]) {
			assert.ok(known.has(`${end.latE7},${end.lonE7}`));
		}
		assert.ok(covers(SQUARE, found.pickup));
	}
});

test("added taxis start on the nearest road, drawn again where it is too far", async () => {
	const { fleet, scenario, spawn } = await demoConfigs();
	const scaled = scaledFleet(
		fleet,
		scenario,
		30,
		weightedZones(scenario, spawn.taxis),
		seededRandom(2),
	);
	const firstCopy = scaled.fleet.vehicles.find(({ id }) =>
		scaled.copies.includes(id),
	);
	// A route service whose nearest road lies 100 m north of a point, 5 km off east of -116.9°
	// (the county's wild east), and that finds no road at all for the first copy's start
	const NORTH_E7 = 9_000;
	const asked: GeoPoint[] = [];
	const router: RoadRouter = {
		async route(stops) {
			const [start] = stops;
			asked.push(start);
			if (start === firstCopy?.start) {
				return NO_ROAD;
			}
			const road = { latE7: start.latE7 + NORTH_E7, lonE7: start.lonE7 };
			const leg: RoadRoute = {
				points: [start, road, start],
				secondsAt: [0, 10, 20],
				metersAt: [0, 100, 200],
				onRoads: true,
				startToRoadMeters: start.lonE7 > -1_169_000_000 ? 5_000 : 100,
				roadToEndMeters: 100,
			};
			return [leg];
		},
	};
	const coverages = coveragesOf(scenario);

	const placed = await startsOnRoads(scaled.fleet, scaled.copies, router, {
		maxOffRoadMeters: 500,
		coverageOf: (zone) => coverages.get(zone),
		random: seededRandom(3),
	});

	for (const [index, vehicle] of placed.vehicles.entries()) {
		const before = scaled.fleet.vehicles[index];
		// Only the copies move; one the service finds no road for stays where it was
		if (!scaled.copies.includes(vehicle.id) || before === firstCopy) {
			assert.deepEqual(vehicle, before);
			continue;
		}
		// The others stand on a road: 100 m north of a start the service was asked for
		assert.equal(vehicle.homeZone, before.homeZone);
		assert.ok(
			asked.some(
				(point) =>
					point.latE7 + NORTH_E7 === vehicle.start.latE7 &&
					point.lonE7 === vehicle.start.lonE7,
			),
		);
	}
	// Starts in the wild east were drawn again: more requests than copies, four per copy at most
	assert.ok(asked.length > scaled.copies.length);
	assert.ok(asked.length <= scaled.copies.length * 4);
});
