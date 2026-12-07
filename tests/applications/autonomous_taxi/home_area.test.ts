import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Coverage } from "../../../demo/autonomous_taxi/demo_events.js";
import {
	HomeArea,
	pointAt,
} from "../../../demo/autonomous_taxi/simulation/home_area.js";
import { straightLineDistance } from "../../../demo/autonomous_taxi/simulation/road_routes.js";

// Where a free taxi cruises: the edge score of its zones (0 at the centre, 1 on the border), the
// turning points of a round, and the way back in. Pure geometry, no network.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Fixtures
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const DOWNTOWN = { latE7: 327157000, lonE7: -1171611000 };
const NORTH = 0;
const EAST = Math.PI / 2;

// Downtown San Diego as the demo's scenario declares it: a circle of 4.5 km
const CIRCLE: Coverage = {
	$type: "com.hivemind-network.defs#geoCircle",
	center: DOWNTOWN,
	radiusMeters: 4_500,
};

// A square of 0.02 degrees around downtown: about 2.2 km north and south, 1.9 km east and west
const SQUARE_CORNERS = [
	{ latE7: DOWNTOWN.latE7 + 100_000, lonE7: DOWNTOWN.lonE7 - 100_000 },
	{ latE7: DOWNTOWN.latE7 + 100_000, lonE7: DOWNTOWN.lonE7 + 100_000 },
	{ latE7: DOWNTOWN.latE7 - 100_000, lonE7: DOWNTOWN.lonE7 + 100_000 },
	{ latE7: DOWNTOWN.latE7 - 100_000, lonE7: DOWNTOWN.lonE7 - 100_000 },
];
const SQUARE: Coverage = {
	$type: "com.hivemind-network.defs#geoPolygon",
	points: SQUARE_CORNERS,
};

// A repeatable stand-in for Math.random
function seeded(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
		return state / 2_147_483_648;
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("home area: edge score", () => {
	test("a circle scores 0 at its centre, 1 on its border, above 1 outside", () => {
		const area = new HomeArea([CIRCLE]);

		assert.equal(area.edgeScore(DOWNTOWN), 0);
		assert.ok(
			Math.abs(area.edgeScore(pointAt(DOWNTOWN, 2_250, NORTH)) - 0.5) < 0.01,
		);
		assert.ok(
			Math.abs(area.edgeScore(pointAt(DOWNTOWN, 4_500, EAST)) - 1) < 0.01,
		);
		assert.ok(area.edgeScore(pointAt(DOWNTOWN, 9_000, EAST)) > 1.9);
		assert.equal(area.contains(pointAt(DOWNTOWN, 4_400, NORTH)), true);
		assert.equal(area.contains(pointAt(DOWNTOWN, 4_700, NORTH)), false);
	});

	test("a polygon scores along the ray from the mean of its corners to its border", () => {
		const area = new HomeArea([SQUARE]);
		const northEdge = {
			latE7: DOWNTOWN.latE7 + 100_000,
			lonE7: DOWNTOWN.lonE7,
		};
		const halfwayEast = {
			latE7: DOWNTOWN.latE7,
			lonE7: DOWNTOWN.lonE7 + 50_000,
		};
		const corner = SQUARE_CORNERS[1];

		assert.equal(area.edgeScore(DOWNTOWN), 0);
		assert.ok(Math.abs(area.edgeScore(northEdge) - 1) < 1e-6);
		assert.ok(Math.abs(area.edgeScore(halfwayEast) - 0.5) < 1e-6);
		assert.ok(Math.abs(area.edgeScore(corner) - 1) < 1e-6);
		assert.equal(
			area.contains({ latE7: DOWNTOWN.latE7 + 120_000, lonE7: DOWNTOWN.lonE7 }),
			false,
		);
	});

	test("with several zones, a point is as far inside as in the zone it lies deepest in", () => {
		const uptown = pointAt(DOWNTOWN, 20_000, NORTH);
		const area = new HomeArea([
			CIRCLE,
			{ ...CIRCLE, center: uptown, radiusMeters: 2_000 } as Coverage,
		]);

		assert.equal(area.edgeScore(uptown), 0);
		assert.equal(area.contains(pointAt(uptown, 1_000, EAST)), true);
		assert.equal(area.contains(pointAt(DOWNTOWN, 10_000, NORTH)), false);
	});

	test("an empty home area is refused", () => {
		assert.throws(() => new HomeArea([]), /at least one zone/);
	});
});

describe("home area: cruising", () => {
	test("deep inside, the turning points lie the radius away, apart from each other", () => {
		const area = new HomeArea([CIRCLE]);
		const [first, second] = area.turningPoints(DOWNTOWN, 1_200, seeded(7));

		assert.ok(Math.abs(straightLineDistance(DOWNTOWN, first) - 1_200) < 5);
		assert.ok(Math.abs(straightLineDistance(DOWNTOWN, second) - 1_200) < 5);
		assert.ok(straightLineDistance(first, second) > 1_000);
	});

	test("near the border, both turning points lie well inside, whatever the draw", () => {
		const area = new HomeArea([CIRCLE]);
		const nearBorder = pointAt(DOWNTOWN, 4_300, EAST);

		for (let seed = 1; seed <= 50; seed++) {
			const points = area.turningPoints(nearBorder, 1_200, seeded(seed));
			for (const point of points) {
				assert.ok(area.edgeScore(point) <= 0.85, `seed ${seed}`);
			}
		}
	});

	test("a zone too small for the radius gets points toward its centre", () => {
		const area = new HomeArea([{ ...CIRCLE, radiusMeters: 300 } as Coverage]);
		const start = pointAt(DOWNTOWN, 200, NORTH);
		const [first, second] = area.turningPoints(start, 1_200, seeded(3));

		assert.ok(area.edgeScore(first) < area.edgeScore(start));
		assert.deepEqual(second, DOWNTOWN);
	});

	test("the way back from outside ends well inside, toward the centre", () => {
		const area = new HomeArea([CIRCLE]);
		const outside = pointAt(DOWNTOWN, 7_000, EAST);
		const back = area.wayBack(outside);

		assert.ok(Math.abs(area.edgeScore(back) - 0.6) < 0.01);
		assert.ok(straightLineDistance(back, outside) < 7_000);
	});
});
