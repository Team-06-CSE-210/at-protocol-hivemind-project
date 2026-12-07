import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
	AtUri,
	Did,
	Draft,
	FeedDeclaration,
} from "../../../core/protocol/interfaces/internal/types.js";
import { DEFAULT_DEMO_CONFIG } from "../../../demo/autonomous_taxi/config/demo_config.js";
import type { DemoFeed } from "../../../demo/autonomous_taxi/demo_network.js";
import {
	shadeOf,
	taxiColorOf,
} from "../../../demo/autonomous_taxi/zone_colors.js";

// The taxis' colours on the map: a taxi takes its zone's colour, in its operator's shade there.
// Pure functions, no network.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Fixtures
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const DOWNTOWN = { latE7: 327157000, lonE7: -1171611000 };
const LA_JOLLA = { latE7: 328328000, lonE7: -1172713000 };
const RED = "#E5484D";
const BLUE = "#3B82F6";
const SHADES = DEFAULT_DEMO_CONFIG.operatorShades;

const HIVEMIND = "did:plc:hivemind" as Did;
const PACIFIC = "did:plc:pacific" as Did;
const NO_FEEDS = "did:plc:nofeeds" as Did;

// A feed with a circle of 5 km around a point
function feed(rkey: string, color: string, center: typeof DOWNTOWN): DemoFeed {
	return {
		uri: `at://did:plc:owner/com.hivemind-network.feed.declaration/${rkey}` as AtUri,
		rkey,
		owner: "did:plc:owner" as Did,
		ownerName: "Feed owner",
		color,
		declaration: {
			displayName: rkey,
			coverage: {
				$type: "com.hivemind-network.defs#geoCircle",
				center,
				radiusMeters: 5_000,
			},
		} as unknown as Draft<FeedDeclaration>,
	};
}

const DOWNTOWN_FEED = feed("downtown", RED, DOWNTOWN);
const LA_JOLLA_FEED = feed("la-jolla", BLUE, LA_JOLLA);
const FEEDS = [DOWNTOWN_FEED, LA_JOLLA_FEED];

// Hivemind serves both zones, Pacific only La Jolla, after Hivemind
const OPERATORS = [
	{ did: HIVEMIND, feeds: [DOWNTOWN_FEED.uri, LA_JOLLA_FEED.uri] },
	{ did: PACIFIC, feeds: [LA_JOLLA_FEED.uri] },
	{ did: NO_FEEDS, feeds: [] },
];

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("shadeOf", () => {
	test("no change keeps the colour", () => {
		assert.equal(shadeOf(RED, { hueDegrees: 0, lightnessPercent: 0 }), RED);
		assert.equal(shadeOf(BLUE, { hueDegrees: 0, lightnessPercent: 0 }), BLUE);
	});

	test("turns the hue round the circle and changes the lightness", () => {
		// Pure red turned by 120 degrees is pure green; by -120 degrees pure blue
		assert.equal(
			shadeOf("#FF0000", { hueDegrees: 120, lightnessPercent: 0 }),
			"#00FF00",
		);
		assert.equal(
			shadeOf("#FF0000", { hueDegrees: -120, lightnessPercent: 0 }),
			"#0000FF",
		);
		// 50 % lightness, 20 points darker: 30 %
		assert.equal(
			shadeOf("#FF0000", { hueDegrees: 0, lightnessPercent: -20 }),
			"#990000",
		);
	});

	test("stays clear of black and white", () => {
		assert.equal(
			shadeOf("#FF0000", { hueDegrees: 0, lightnessPercent: 80 }),
			"#FFB3B3",
		);
		assert.equal(
			shadeOf("#FF0000", { hueDegrees: 0, lightnessPercent: -80 }),
			"#4D0000",
		);
	});

	test("refuses what is not #rrggbb", () => {
		assert.throws(() => shadeOf("red", { hueDegrees: 0, lightnessPercent: 0 }));
	});
});

describe("taxiColorOf", () => {
	const colorOf = taxiColorOf(FEEDS, OPERATORS, SHADES);

	test("a taxi with a zone of its own takes that zone", () => {
		assert.deepEqual(
			colorOf({
				operator: HIVEMIND,
				vehicle: { homeZone: "la-jolla", start: DOWNTOWN },
			}),
			{ zone: LA_JOLLA_FEED.uri, color: BLUE },
		);
	});

	test("else the first of its operator's zones that covers its start", () => {
		assert.deepEqual(
			colorOf({ operator: HIVEMIND, vehicle: { start: LA_JOLLA } }),
			{ zone: LA_JOLLA_FEED.uri, color: BLUE },
		);
		assert.deepEqual(
			colorOf({ operator: HIVEMIND, vehicle: { start: DOWNTOWN } }),
			{ zone: DOWNTOWN_FEED.uri, color: RED },
		);
	});

	test("else its operator's first zone", () => {
		const farAway = { latE7: 340000000, lonE7: -1180000000 };
		assert.deepEqual(
			colorOf({ operator: PACIFIC, vehicle: { start: farAway } }),
			{ zone: LA_JOLLA_FEED.uri, color: shadeOf(BLUE, SHADES[1]) },
		);
	});

	test("the second operator of a zone gets the second shade", () => {
		const { color } = colorOf({
			operator: PACIFIC,
			vehicle: { start: LA_JOLLA },
		});
		assert.equal(color, shadeOf(BLUE, SHADES[1]));
		assert.notEqual(color, BLUE);
	});

	test("the shades go round", () => {
		const one = taxiColorOf(FEEDS, OPERATORS, [SHADES[0]]);
		assert.equal(
			one({ operator: PACIFIC, vehicle: { start: LA_JOLLA } }).color,
			BLUE,
		);
	});

	test("a taxi whose operator follows no feed has no zone and a grey", () => {
		const colored = colorOf({
			operator: NO_FEEDS,
			vehicle: { start: DOWNTOWN },
		});
		assert.equal(colored.zone, undefined);
		assert.match(colored.color, /^#[0-9A-F]{6}$/);
	});
});
