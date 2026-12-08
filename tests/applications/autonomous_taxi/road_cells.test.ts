import assert from "node:assert/strict";
import { test } from "node:test";
import type { GeoPoint } from "../../../demo/autonomous_taxi/demo_events.js";
import { RoadCells } from "../../../demo/autonomous_taxi/simulation/road_cells.js";
import { straightLineDistance } from "../../../demo/autonomous_taxi/simulation/road_routes.js";
import { seededRandom } from "../../../demo/autonomous_taxi/simulation/scaled_fleet.js";

// Places on roads the demo knows, for the crowd (crowd.ts): whether a point lies within the reach
// of a known place, and never beyond it, and known places drawn for a ride's ends.

// About 0.0009° of latitude are 100 m
const METERS_PER_E7_LAT = 111_320 / 10_000_000;

test("a point is near a road within the reach of a known place on it, and not beyond", () => {
	const roads = new RoadCells();
	const road = Array.from({ length: 50 }, (_, index) => ({
		latE7: 327_000_000,
		lonE7: -1_171_600_000 + index * 1_000,
	}));
	roads.note(road);
	assert.ok(roads.size > 0 && roads.size <= road.length);

	for (const meters of [0, 120, 300, 480]) {
		const point = {
			latE7: 327_000_000 + Math.round(meters / METERS_PER_E7_LAT),
			lonE7: -1_171_580_000,
		};
		assert.equal(roads.near(point, 500), true, `${meters} m north`);
	}
	for (const meters of [520, 800, 5_000]) {
		const point = {
			latE7: 327_000_000 - Math.round(meters / METERS_PER_E7_LAT),
			lonE7: -1_171_580_000,
		};
		assert.equal(roads.near(point, 500), false, `${meters} m south`);
	}
});

test("near agrees with the distance to the nearest known place", () => {
	const roads = new RoadCells();
	const places = Array.from({ length: 300 }, (_, index) => ({
		latE7: 327_000_000 + ((index * 7_919) % 200_000),
		lonE7: -1_172_000_000 + ((index * 104_729) % 300_000),
	}));
	roads.note(places);
	for (let index = 0; index < 500; index++) {
		const point = {
			latE7: 327_000_000 + ((index * 15_485) % 200_000),
			lonE7: -1_172_000_000 + ((index * 32_452) % 300_000),
		};
		const nearest = Math.min(
			...places.map((place) => straightLineDistance(place, point)),
		);
		// A cell keeps its first place, so a point may miss a place up to a cell away; never more
		if (nearest <= 350) {
			assert.equal(roads.near(point, 500), true);
		}
		if (nearest > 500) {
			assert.equal(roads.near(point, 500), false);
		}
	}
});

test("sample draws known places that fit, and none when none fits", () => {
	const roads = new RoadCells();
	const random = seededRandom(4);
	assert.equal(
		roads.sample(random, () => true),
		undefined,
	);
	const places = Array.from({ length: 50 }, (_, index) => ({
		latE7: 327_000_000 + index * 20_000,
		lonE7: -1_172_000_000,
	}));
	roads.note(places);
	const north = (place: GeoPoint) => place.latE7 >= 327_500_000;
	for (let draw = 0; draw < 20; draw++) {
		const place = roads.sample(random, north);
		assert.ok(place !== undefined && north(place));
		assert.ok(
			places.some(
				({ latE7, lonE7 }) => latE7 === place.latE7 && lonE7 === place.lonE7,
			),
		);
	}
	assert.equal(
		roads.sample(random, () => false),
		undefined,
	);
});
