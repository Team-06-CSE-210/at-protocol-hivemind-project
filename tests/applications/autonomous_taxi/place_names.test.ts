import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type PlaceNamesConfig,
	placeNamerOf,
} from "../../../demo/autonomous_taxi/place_names.js";
import { BALBOA_PARK, LITTLE_ITALY } from "../../coordinator/fixtures.js";

// The address near a point, with a fake in place of the two services: which one is asked, what
// becomes of its answer, and that a failure leaves the place without a name and the token out
// of every message.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Fixtures
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A short wait between two requests to Nominatim, so the test of it takes a moment only
const CONFIG: PlaceNamesConfig = {
	accessTokenVariable: "TEST_PLACES_TOKEN",
	nominatimIntervalMs: 60,
	userAgent: "hivemind-test",
	timeoutMs: 1_000,
};
const TOKEN = "secret-token";

// A service that answers every request with the same JSON, and notes what it was asked and when
function service(answer: unknown, status = 200) {
	const requests: { url: string; userAgent: string | null; at: number }[] = [];
	const fetchPlace = (async (url, init) => {
		requests.push({
			url: String(url),
			userAgent: new Headers(init?.headers).get("User-Agent"),
			at: Date.now(),
		});
		return new Response(JSON.stringify(answer), { status });
	}) as typeof fetch;
	return { requests, fetchPlace };
}

// A namer on the fake service, and the failures it reported
function namer(environment: Record<string, string>, fetchPlace: typeof fetch) {
	const errors: unknown[] = [];
	const { nameOf } = placeNamerOf(
		CONFIG,
		environment,
		(error) => errors.push(error),
		fetchPlace,
	);
	return { nameOf, errors };
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

test("with the token, Mapbox is asked and its street and city make the address", async () => {
	const { requests, fetchPlace } = service({
		features: [
			{
				properties: {
					name: "1735 India Street",
					place_formatted: "San Diego, California 92101, United States",
				},
			},
		],
	});
	const { nameOf, errors } = namer(
		{ [CONFIG.accessTokenVariable]: TOKEN },
		fetchPlace,
	);

	assert.equal(await nameOf(LITTLE_ITALY), "1735 India Street, San Diego");

	const [{ url, userAgent }] = requests;
	assert.ok(
		url.startsWith("https://api.mapbox.com/search/geocode/v6/reverse?"),
	);
	assert.ok(url.includes("longitude=-117.1683&latitude=32.7254"));
	assert.ok(url.includes(`access_token=${TOKEN}`));
	assert.equal(userAgent, "hivemind-test");
	assert.deepEqual(errors, []);
});

test("Mapbox's street alone is an address, and no feature is none", async () => {
	const street = service({ features: [{ properties: { name: "El Prado" } }] });
	const nothing = service({ features: [] });
	const environment = { [CONFIG.accessTokenVariable]: TOKEN };

	assert.equal(
		await namer(environment, street.fetchPlace).nameOf(BALBOA_PARK),
		"El Prado",
	);
	assert.equal(
		await namer(environment, nothing.fetchPlace).nameOf(BALBOA_PARK),
		undefined,
	);
});

test("without the token, Nominatim is asked and its road and area make the address", async () => {
	const { requests, fetchPlace } = service({
		name: "Museum of Us",
		address: { house_number: "1350", road: "El Prado", suburb: "Balboa Park" },
	});
	const { nameOf } = namer({}, fetchPlace);

	assert.equal(await nameOf(BALBOA_PARK), "1350 El Prado, Balboa Park");

	const [{ url }] = requests;
	assert.ok(url.startsWith("https://nominatim.openstreetmap.org/reverse?"));
	assert.ok(url.includes("lat=32.7341&lon=-117.1446"));
});

test("Nominatim's place name stands in for a road, and no address is none", async () => {
	const park = service({ name: "Balboa Park", address: { city: "San Diego" } });
	const sea = service({ error: "Unable to geocode" });

	assert.equal(
		await namer({}, park.fetchPlace).nameOf(BALBOA_PARK),
		"Balboa Park, San Diego",
	);
	assert.equal(await namer({}, sea.fetchPlace).nameOf(BALBOA_PARK), undefined);
});

test("Nominatim is asked at most once per interval", async () => {
	const { requests, fetchPlace } = service({ address: { road: "El Prado" } });
	const { nameOf } = namer({}, fetchPlace);

	await Promise.all([nameOf(LITTLE_ITALY), nameOf(BALBOA_PARK)]);

	const [first, second] = requests;
	// Timers may fire a millisecond early
	assert.ok(second.at - first.at >= CONFIG.nominatimIntervalMs - 5);
});

test("a service that fails leaves the place without a name, and its token out of the report", async () => {
	const down = service({}, 503);
	const offline = (async (url) => {
		throw new TypeError(`fetch failed: ${String(url)}`);
	}) as typeof fetch;
	const environment = { [CONFIG.accessTokenVariable]: TOKEN };

	for (const fetchPlace of [down.fetchPlace, offline]) {
		const { nameOf, errors } = namer(environment, fetchPlace);

		assert.equal(await nameOf(LITTLE_ITALY), undefined);
		assert.equal(errors.length, 1);
		const [error] = errors;
		assert.ok(error instanceof Error);
		assert.match(error.message, /^No address for a place/);
		assert.ok(!error.message.includes(TOKEN));
	}
});
