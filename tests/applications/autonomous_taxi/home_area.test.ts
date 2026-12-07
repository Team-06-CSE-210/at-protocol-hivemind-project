import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Coverage } from "../../../demo/autonomous_taxi/demo_events.js";
import {
	EDGE_MARGIN_METERS,
	HomeArea,
	pointAt,
} from "../../../demo/autonomous_taxi/simulation/home_area.js";
import { straightLineDistance } from "../../../demo/autonomous_taxi/simulation/road_routes.js";

// Where a free taxi cruises: the flat edge score of its zones (1 deep inside, falling to 0 on the
// border over the last kilometre, -1 outside), the turning points of a round, and the way back
// in. Pure geometry, no network.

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

// An L: the square without its north-east quarter, so its middle lies on the border and the
// north-east quarter is outside
const L_SHAPE: Coverage = {
	$type: "com.hivemind-network.defs#geoPolygon",
	points: [
		SQUARE_CORNERS[0],
		{ latE7: DOWNTOWN.latE7 + 100_000, lonE7: DOWNTOWN.lonE7 },
		DOWNTOWN,
		{ latE7: DOWNTOWN.latE7, lonE7: DOWNTOWN.lonE7 + 100_000 },
		SQUARE_CORNERS[2],
		SQUARE_CORNERS[3],
	],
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
	test("a circle scores 1 deep inside, falling to 0 over the last kilometre, -1 outside", () => {
		const area = new HomeArea([CIRCLE]);

		assert.equal(area.edgeScore(DOWNTOWN), 1);
		assert.equal(area.edgeScore(pointAt(DOWNTOWN, 3_000, NORTH)), 1);
		assert.ok(
			Math.abs(area.edgeScore(pointAt(DOWNTOWN, 4_000, EAST)) - 0.5) < 0.01,
		);
		assert.ok(Math.abs(area.edgeScore(pointAt(DOWNTOWN, 4_499, EAST))) < 0.01);
		assert.equal(area.edgeScore(pointAt(DOWNTOWN, 9_000, EAST)), -1);
		assert.equal(area.contains(pointAt(DOWNTOWN, 4_400, NORTH)), true);
		assert.equal(area.contains(pointAt(DOWNTOWN, 4_700, NORTH)), false);
	});

	test("a polygon scores by the distance to its nearest edge", () => {
		const area = new HomeArea([SQUARE]);
		// The square's north edge is about 1.1 km north of downtown
		const halfMarginInside = {
			latE7:
				DOWNTOWN.latE7 +
				100_000 -
				Math.round((EDGE_MARGIN_METERS / 2 / 111_320) * 1e7),
			lonE7: DOWNTOWN.lonE7,
		};

		// The nearest edges, east and west, are about 937 m from downtown
		assert.ok(Math.abs(area.edgeScore(DOWNTOWN) - 0.937) < 0.01);
		assert.ok(Math.abs(area.edgeScore(halfMarginInside) - 0.5) < 0.01);
		assert.ok(Math.abs(area.edgeScore(SQUARE_CORNERS[1])) < 0.01);
		assert.equal(
			area.edgeScore({
				latE7: DOWNTOWN.latE7 + 120_000,
				lonE7: DOWNTOWN.lonE7,
			}),
			-1,
		);
	});

	test("a polygon that is not convex scores right in its notch", () => {
		const area = new HomeArea([L_SHAPE]);
		const inNotch = {
			latE7: DOWNTOWN.latE7 + 50_000,
			lonE7: DOWNTOWN.lonE7 + 50_000,
		};
		const inLeg = {
			latE7: DOWNTOWN.latE7 - 50_000,
			lonE7: DOWNTOWN.lonE7 - 50_000,
		};

		assert.equal(area.contains(inNotch), false);
		assert.equal(area.contains(inLeg), true);
		// The way back from the notch ends inside the L, not at its middle on the border
		assert.ok(area.edgeScore(area.wayBack(inNotch)) >= 0.5);
	});

	test("with several zones, a point is as far inside as in the zone it lies deepest in", () => {
		const uptown = pointAt(DOWNTOWN, 20_000, NORTH);
		const area = new HomeArea([
			CIRCLE,
			{ ...CIRCLE, center: uptown, radiusMeters: 2_000 } as Coverage,
		]);

		assert.equal(area.edgeScore(uptown), 1);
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

	test("near the border, both turning points lie inside with a margin, whatever the draw", () => {
		const area = new HomeArea([CIRCLE]);
		const nearBorder = pointAt(DOWNTOWN, 4_300, EAST);

		for (let seed = 1; seed <= 50; seed++) {
			const points = area.turningPoints(nearBorder, 1_200, seeded(seed));
			for (const point of points) {
				assert.ok(area.edgeScore(point) >= 0.3, `seed ${seed}`);
			}
		}
	});

	test("a zone too small for the radius gets points toward its anchor", () => {
		const area = new HomeArea([{ ...CIRCLE, radiusMeters: 300 } as Coverage]);
		const start = pointAt(DOWNTOWN, 200, NORTH);
		const [first, second] = area.turningPoints(start, 1_200, seeded(3));

		assert.ok(
			straightLineDistance(first, DOWNTOWN) <
				straightLineDistance(start, DOWNTOWN),
		);
		assert.deepEqual(second, DOWNTOWN);
	});

	test("the way back from outside ends well inside, toward the anchor", () => {
		const area = new HomeArea([CIRCLE]);
		const outside = pointAt(DOWNTOWN, 7_000, EAST);
		const back = area.wayBack(outside);

		assert.ok(area.edgeScore(back) >= 0.5);
		assert.ok(straightLineDistance(back, outside) < 4_000);
	});
});
