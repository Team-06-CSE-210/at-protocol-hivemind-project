import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { GeoPoint } from "../../../core/protocol/interfaces/internal/types.js";
import {
	durationOf,
	estimateLegs,
	lengthOf,
	NO_ROAD,
	OsrmRoadRouter,
	type OsrmRoutingConfig,
	positionAt,
	roadsideStops,
	routeServiceOf,
	stopsFarFromRoad,
	straightLineDistance,
	straightRoute,
	withStops,
} from "../../../demo/autonomous_taxi/simulation/road_routes.js";

// The taxis' routes on their own: OSRM answers come from a fake fetch, nothing goes online.

const CONFIG: OsrmRoutingConfig = {
	name: "Test OSRM",
	baseUrl: "https://osrm.example/routed-car",
	routePath: "route/v1/driving",
	attribution: "Routes: test",
	userAgent: "hivemind-test",
	minIntervalMs: 0,
	timeoutMs: 1_000,
};

// A service that needs an access token, as Mapbox's Directions API does
const TOKEN_CONFIG: OsrmRoutingConfig = {
	...CONFIG,
	name: "Test Mapbox",
	baseUrl: "https://api.example",
	routePath: "directions/v5/mapbox/driving-traffic",
	accessTokenVariable: "TEST_ROUTE_TOKEN",
};

const TAXI = { latE7: 327549000, lonE7: -1171970000 };
const PICKUP = { latE7: 327480000, lonE7: -1171640000 };
const DROPOFF = { latE7: 327980000, lonE7: -1172400000 };

// An OSRM answer for TAXI -> PICKUP -> DROPOFF: the stops snapped a little onto the road, two
// stretches per leg; the geometry shares the point between the legs
const OSRM_ANSWER = {
	code: "Ok",
	routes: [
		{
			geometry: {
				coordinates: [
					[-117.1971, 32.7549],
					[-117.18, 32.752],
					[-117.164, 32.7481],
					[-117.2, 32.77],
					[-117.24, 32.798],
				],
			},
			legs: [
				{ annotation: { distance: [1700, 1600], duration: [100, 120] } },
				{ annotation: { distance: [4000, 4500], duration: [200, 300] } },
			],
		},
	],
};

// The same route asked for without its way (overview=false): each leg's totals, and how far the
// service moved each stop onto the road (9 m, 11 m, 0 m)
const OSRM_TOTALS = {
	code: "Ok",
	routes: [
		{
			legs: [
				{ distance: 3300, duration: 220 },
				{ distance: 8500, duration: 500 },
			],
		},
	],
	waypoints: [{ distance: 9 }, { distance: 11 }, { distance: 0 }],
};

// A service of one's own, named by an environment variable
const OWN_CONFIG: OsrmRoutingConfig = {
	...CONFIG,
	name: "Test own OSRM",
	baseUrl: "",
	baseUrlVariable: "TEST_OSRM_URL",
	unmetered: true,
};

// A fetch that answers with the given body, and the URLs it was asked for
function fakeFetch(body: unknown, status = 200) {
	const urls: string[] = [];
	const fetchRoute = (async (input: string | URL | Request) => {
		urls.push(String(input));
		return new Response(JSON.stringify(body), { status });
	}) as typeof fetch;
	return { urls, fetchRoute };
}

describe("road routes: OSRM", () => {
	test("splits the route into legs that start and end at the exact stops", async () => {
		const { urls, fetchRoute } = fakeFetch(OSRM_ANSWER);
		const legs = await new OsrmRoadRouter(CONFIG, { fetchRoute }).route([
			TAXI,
			PICKUP,
			DROPOFF,
		]);

		assert.equal(urls.length, 1);
		assert.match(
			urls[0],
			/^https:\/\/osrm\.example\/routed-car\/route\/v1\/driving\/-117\.197,32\.7549;-117\.164,32\.748;-117\.24,32\.798\?/,
		);
		assert.ok(Array.isArray(legs));
		assert.equal(legs.length, 2);
		const [toPickup, toDropoff] = legs;
		assert.deepEqual(toPickup.points[0], TAXI);
		assert.deepEqual(toPickup.points.at(-1), PICKUP);
		assert.deepEqual(toDropoff.points[0], PICKUP);
		assert.deepEqual(toDropoff.points.at(-1), DROPOFF);
		assert.ok(toPickup.onRoads && toDropoff.onRoads);
		// Stops, the road's three points, stops: the way onto and off the road adds a little
		assert.equal(toPickup.points.length, 5);
		assert.ok(durationOf(toPickup) >= 220 && durationOf(toPickup) < 222);
		assert.ok(durationOf(toDropoff) >= 500 && durationOf(toDropoff) < 502);
		assert.ok(lengthOf(toPickup) >= 3300 && lengthOf(toPickup) < 3330);
		assert.equal(toPickup.secondsAt.length, toPickup.points.length);
	});

	test("counts the turns the leg's duration holds, spread over its stretches", async () => {
		// Stretches of 100 and 120 s, but 264 s for the leg: 44 s of turns, 20 % on every stretch.
		// The second leg's duration adds nothing, so its stretches stay as they are
		const [first, second] = OSRM_ANSWER.routes[0].legs;
		const answer = {
			...OSRM_ANSWER,
			routes: [
				{
					...OSRM_ANSWER.routes[0],
					legs: [
						{ ...first, duration: 264 },
						{ ...second, duration: 500 },
					],
				},
			],
		};
		const { fetchRoute } = fakeFetch(answer);
		const legs = await new OsrmRoadRouter(CONFIG, { fetchRoute }).route([
			TAXI,
			PICKUP,
			DROPOFF,
		]);

		assert.ok(Array.isArray(legs));
		const [toPickup, toDropoff] = legs;
		// The road's stretches: from the point onto the road (index 1) to the last road point
		const onRoad = (leg: (typeof legs)[number]) =>
			leg.secondsAt[leg.secondsAt.length - 2] - leg.secondsAt[1];
		assert.ok(Math.abs(onRoad(toPickup) - 264) < 1e-9);
		assert.ok(Math.abs(onRoad(toDropoff) - 500) < 1e-9);
		// The first stretch takes its share of the turns: 100 s of 220, times 264
		assert.ok(
			Math.abs(toPickup.secondsAt[2] - toPickup.secondsAt[1] - 120) < 1e-9,
		);
	});

	test("answers nothing, and says why, when the service fails, errs or is out of reach", async () => {
		const stops = [TAXI, PICKUP];
		const offline = (async () => {
			throw new TypeError("fetch failed");
		}) as typeof fetch;
		const cases: Array<[string, typeof fetch]> = [
			["refused", fakeFetch({ code: "InvalidQuery" }, 400).fetchRoute],
			["server error", fakeFetch({}, 500).fetchRoute],
			["not OSRM", fakeFetch({ code: "Ok", routes: [{}] }).fetchRoute],
			["offline", offline],
		];
		for (const [name, fetchRoute] of cases) {
			const errors: unknown[] = [];
			const router = new OsrmRoadRouter(CONFIG, {
				fetchRoute,
				onError: (error) => errors.push(error),
			});
			assert.equal(await router.route(stops), undefined, name);
			assert.equal(errors.length, 1, name);
		}
	});

	test("answers NO_ROAD, not as an error, when the service finds no road joining the stops", async () => {
		const cases: Array<[string, typeof fetch]> = [
			[
				"Mapbox: roads that do not connect",
				fakeFetch({ code: "NoRoute" }).fetchRoute,
			],
			[
				"OSRM: no road reaches a stop",
				fakeFetch({ code: "NoSegment" }, 400).fetchRoute,
			],
		];
		for (const [name, fetchRoute] of cases) {
			const errors: unknown[] = [];
			const router = new OsrmRoadRouter(CONFIG, {
				fetchRoute,
				onError: (error) => errors.push(error),
			});
			assert.equal(await router.route([TAXI, PICKUP]), NO_ROAD, name);
			assert.equal(errors.length, 0, name);
		}
	});

	test("spaces requests from when the previous one was sent, also after a stall", async () => {
		const sentAt: number[] = [];
		const fetchRoute = (async () => {
			sentAt.push(Date.now());
			return new Response(JSON.stringify(OSRM_ANSWER));
		}) as typeof fetch;
		const router = new OsrmRoadRouter(
			{ ...CONFIG, minIntervalMs: 50 },
			{ fetchRoute },
		);
		const requests = [0, 1, 2].map(() => router.route([TAXI, PICKUP, DROPOFF]));
		// Block the event loop past both waits, so their timers fire late, together
		const blockedUntil = Date.now() + 200;
		while (Date.now() < blockedUntil) {
			// busy
		}
		await Promise.all(requests);

		assert.equal(sentAt.length, 3);
		assert.ok(sentAt[1] - sentAt[0] >= 45, `${sentAt[1] - sentAt[0]} ms`);
		assert.ok(sentAt[2] - sentAt[1] >= 45, `${sentAt[2] - sentAt[1]} ms`);
	});

	test("never sends a request called off before its turn, and keeps the pace without it", async () => {
		const { urls, fetchRoute } = fakeFetch(OSRM_ANSWER);
		const errors: unknown[] = [];
		const router = new OsrmRoadRouter(
			{ ...CONFIG, minIntervalMs: 100 },
			{ fetchRoute, onError: (error) => errors.push(error) },
		);
		const first = router.route([TAXI, PICKUP, DROPOFF]);
		const callOff = new AbortController();
		const calledOff = router.route([PICKUP, TAXI, DROPOFF], callOff.signal);
		callOff.abort();
		const started = Date.now();
		await first;
		const third = router.route([TAXI, PICKUP, DROPOFF]);

		assert.equal(await calledOff, undefined);
		assert.ok(Array.isArray(await third));
		// The called-off request was never sent, and is not an error
		assert.equal(urls.length, 2);
		assert.ok(!urls.some((url) => url.includes("32.748;-117.197,")));
		assert.equal(errors.length, 0);
		// The third waited one interval after the first, not two
		assert.ok(Date.now() - started < 190, `${Date.now() - started} ms`);
	});

	test("gives up a request in flight when it is called off, without an error", async () => {
		const errors: unknown[] = [];
		const fetchRoute = ((_input: string | URL | Request, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(init.signal?.reason),
				);
			})) as typeof fetch;
		const router = new OsrmRoadRouter(CONFIG, {
			fetchRoute,
			onError: (error) => errors.push(error),
		});
		const callOff = new AbortController();
		const answer = router.route([TAXI, PICKUP], callOff.signal);
		setTimeout(() => callOff.abort(), 10);
		assert.equal(await answer, undefined);
		assert.equal(errors.length, 0);
	});

	test("waits minIntervalMs between two requests", async () => {
		const { fetchRoute } = fakeFetch(OSRM_ANSWER);
		const router = new OsrmRoadRouter(
			{ ...CONFIG, minIntervalMs: 50 },
			{ fetchRoute },
		);
		const started = Date.now();
		await Promise.all([
			router.route([TAXI, PICKUP, DROPOFF]),
			router.route([TAXI, PICKUP, DROPOFF]),
		]);
		assert.ok(Date.now() - started >= 45);
	});

	test("sends the access token to a service that needs one, and never reports it", async () => {
		const { urls, fetchRoute } = fakeFetch({ message: "Not Authorized" }, 401);
		const errors: unknown[] = [];
		const router = new OsrmRoadRouter(TOKEN_CONFIG, {
			accessToken: "secret+token",
			fetchRoute,
			onError: (error) => errors.push(error),
		});
		assert.equal(await router.route([TAXI, PICKUP]), undefined);

		assert.match(
			urls[0],
			/^https:\/\/api\.example\/directions\/v5\/mapbox\/driving-traffic\/-117\.197,32\.7549;-117\.164,32\.748\?.*&access_token=secret%2Btoken$/,
		);
		assert.equal(errors.length, 1);
		assert.doesNotMatch(String(errors[0]), /secret/);
	});

	test("estimates the legs' meters and seconds from an answer without the way", async () => {
		const { urls, fetchRoute } = fakeFetch(OSRM_TOTALS);
		const router = new OsrmRoadRouter(CONFIG, { fetchRoute });
		const legs = await router.estimate([TAXI, PICKUP, DROPOFF]);

		// The same stops as route() asks for, without the way's points
		assert.equal(
			urls[0],
			"https://osrm.example/routed-car/route/v1/driving/-117.197,32.7549;-117.164,32.748;-117.24,32.798?overview=false",
		);
		assert.ok(Array.isArray(legs));
		// Each leg with the way onto and off the road, at the leg's speed (15 m/s and 17 m/s)
		assert.equal(legs.length, 2);
		assert.equal(legs[0].meters, 3320);
		assert.ok(Math.abs(legs[0].seconds - (220 + 20 / 15)) < 1e-9);
		assert.equal(legs[1].meters, 8511);
		assert.ok(Math.abs(legs[1].seconds - (500 + 11 / 17)) < 1e-9);
	});

	test("an estimate agrees with the totals of the route it stands for", async () => {
		const stops = [TAXI, PICKUP, DROPOFF];
		const routed = await new OsrmRoadRouter(CONFIG, {
			fetchRoute: fakeFetch(OSRM_ANSWER).fetchRoute,
		}).route(stops);
		const estimated = await new OsrmRoadRouter(CONFIG, {
			fetchRoute: fakeFetch(OSRM_TOTALS).fetchRoute,
		}).estimate(stops);
		assert.ok(Array.isArray(routed) && Array.isArray(estimated));
		for (const [index, leg] of routed.entries()) {
			// Within the rounding of the stops' distances from the road (9 m, 11 m)
			assert.ok(Math.abs(lengthOf(leg) - estimated[index].meters) < 2);
			assert.ok(Math.abs(durationOf(leg) - estimated[index].seconds) < 1);
		}
	});

	test("an estimate fails as a route does: nothing with the reason, or NO_ROAD", async () => {
		const errors: unknown[] = [];
		const onError = (error: unknown) => errors.push(error);
		const stops = [TAXI, PICKUP, DROPOFF];
		// A leg is missing, the totals are no numbers, the server errs
		for (const [body, status] of [
			[{ code: "Ok", routes: [{ legs: [{ distance: 1, duration: 1 }] }] }, 200],
			[{ code: "Ok", routes: [{ legs: [{}, { distance: 1 }] }] }, 200],
			[{ message: "down" }, 500],
		] as const) {
			const { fetchRoute } = fakeFetch(body, status);
			const router = new OsrmRoadRouter(CONFIG, { fetchRoute, onError });
			assert.equal(await router.estimate(stops), undefined);
		}
		assert.equal(errors.length, 3);
		const { fetchRoute } = fakeFetch({ code: "NoRoute" }, 400);
		const router = new OsrmRoadRouter(CONFIG, { fetchRoute, onError });
		assert.equal(await router.estimate(stops), NO_ROAD);
		assert.equal(errors.length, 3);
	});

	test("estimates from a router's routes when it has no estimate of its own", async () => {
		const leg = straightRoute(TAXI, PICKUP, 10);
		const legs = await estimateLegs({ route: async () => [leg] }, [
			TAXI,
			PICKUP,
		]);
		assert.deepEqual(legs, [
			{ meters: lengthOf(leg), seconds: durationOf(leg) },
		]);
		assert.equal(
			await estimateLegs({ route: async () => NO_ROAD }, [TAXI, PICKUP]),
			NO_ROAD,
		);
		assert.equal(
			await estimateLegs({ route: async () => undefined }, [TAXI, PICKUP]),
			undefined,
		);
	});

	test("has at most maxConcurrent requests in flight, and sends the rest as they end", async () => {
		let inFlight = 0;
		let most = 0;
		let sent = 0;
		const fetchRoute = (async () => {
			sent++;
			inFlight++;
			most = Math.max(most, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 5));
			inFlight--;
			return new Response(JSON.stringify(OSRM_TOTALS));
		}) as typeof fetch;
		const router = new OsrmRoadRouter(
			{ ...CONFIG, maxConcurrent: 3 },
			{ fetchRoute },
		);
		const answers = await Promise.all(
			Array.from({ length: 10 }, () =>
				router.estimate([TAXI, PICKUP, DROPOFF]),
			),
		);
		assert.equal(sent, 10);
		assert.equal(most, 3);
		assert.ok(answers.every(Array.isArray));
	});

	test("a request called off while it waits for a free slot is never sent", async () => {
		let sent = 0;
		let answerFirst = () => {};
		const fetchRoute = (async () => {
			sent++;
			if (sent === 1) {
				await new Promise<void>((resolve) => {
					answerFirst = resolve;
				});
			}
			return new Response(JSON.stringify(OSRM_TOTALS));
		}) as typeof fetch;
		const router = new OsrmRoadRouter(
			{ ...CONFIG, maxConcurrent: 1 },
			{ fetchRoute },
		);
		const stops = [TAXI, PICKUP, DROPOFF];
		const first = router.estimate(stops);
		const callOff = new AbortController();
		const second = router.estimate(stops, callOff.signal);
		const third = router.estimate(stops);
		await new Promise((resolve) => setTimeout(resolve, 5));
		assert.equal(sent, 1);

		// The second gives up at once, without waiting for the slot; when the first ends, its
		// slot goes to the third
		callOff.abort();
		assert.equal(await second, undefined);
		assert.equal(sent, 1);
		answerFirst();
		assert.ok(Array.isArray(await first));
		assert.ok(Array.isArray(await third));
		assert.equal(sent, 2);
	});

	test("sends a request again when its connection failed, as often as the service allows", async () => {
		// The first attempt of each request finds its connection closed
		const failing = () => {
			let sent = 0;
			const fetchRoute = (async () => {
				sent++;
				if (sent % 2 === 1) {
					throw new TypeError("fetch failed");
				}
				return new Response(JSON.stringify(OSRM_TOTALS));
			}) as typeof fetch;
			return { fetchRoute, sent: () => sent };
		};
		const stops = [TAXI, PICKUP, DROPOFF];
		const errors: unknown[] = [];
		const onError = (error: unknown) => errors.push(error);

		const again = failing();
		const retrying = new OsrmRoadRouter(
			{ ...CONFIG, retries: 1 },
			{ fetchRoute: again.fetchRoute, onError },
		);
		assert.ok(Array.isArray(await retrying.estimate(stops)));
		assert.equal(again.sent(), 2);
		assert.equal(errors.length, 0);

		// Without retries the failure is the answer, with its reason
		const once = failing();
		const plain = new OsrmRoadRouter(CONFIG, {
			fetchRoute: once.fetchRoute,
			onError,
		});
		assert.equal(await plain.estimate(stops), undefined);
		assert.equal(once.sent(), 1);
		assert.equal(errors.length, 1);
	});

	test("does not send a request again once the caller gave it up", async () => {
		let sent = 0;
		const callOff = new AbortController();
		const fetchRoute = (async () => {
			sent++;
			callOff.abort();
			throw new TypeError("fetch failed");
		}) as typeof fetch;
		const errors: unknown[] = [];
		const router = new OsrmRoadRouter(
			{ ...CONFIG, retries: 3 },
			{ fetchRoute, onError: (error) => errors.push(error) },
		);
		assert.equal(
			await router.estimate([TAXI, PICKUP, DROPOFF], callOff.signal),
			undefined,
		);
		assert.equal(sent, 1);
		assert.equal(errors.length, 0);
	});

	test("a service of one's own is unmetered; the public ones are not", () => {
		assert.equal(new OsrmRoadRouter(OWN_CONFIG).unmetered, true);
		assert.equal(new OsrmRoadRouter(CONFIG).unmetered, false);
	});

	test("picks one's own service where its URL is set, at that URL", () => {
		const services = [OWN_CONFIG, TOKEN_CONFIG, CONFIG];
		assert.deepEqual(
			routeServiceOf(services, { TEST_OSRM_URL: " http://osrm:5000/ " }),
			{ service: { ...OWN_CONFIG, baseUrl: "http://osrm:5000" } },
		);
		// Not set, or empty: the next service that can be used
		assert.deepEqual(routeServiceOf(services, { TEST_OSRM_URL: "" }), {
			service: CONFIG,
		});
		assert.deepEqual(routeServiceOf(services, { TEST_ROUTE_TOKEN: "token" }), {
			service: TOKEN_CONFIG,
			accessToken: "token",
		});
		assert.equal(routeServiceOf([OWN_CONFIG], {}), undefined);
	});

	test("picks the first service it can use: with its token set, or needing none", () => {
		const services = [TOKEN_CONFIG, CONFIG];
		assert.deepEqual(routeServiceOf(services, { TEST_ROUTE_TOKEN: "token" }), {
			service: TOKEN_CONFIG,
			accessToken: "token",
		});
		assert.deepEqual(routeServiceOf(services, { TEST_ROUTE_TOKEN: "" }), {
			service: CONFIG,
		});
		assert.deepEqual(routeServiceOf(services, {}), { service: CONFIG });
		assert.equal(routeServiceOf([TOKEN_CONFIG], {}), undefined);
	});
});

describe("road routes: driving a leg", () => {
	test("a straight leg takes its length at the given speed", () => {
		const leg = straightRoute(TAXI, PICKUP, 10);
		assert.equal(leg.onRoads, false);
		assert.equal(lengthOf(leg), straightLineDistance(TAXI, PICKUP));
		assert.ok(
			Math.abs(durationOf(leg) - straightLineDistance(TAXI, PICKUP) / 10) <
				1e-9,
		);
	});

	test("finds the position after some seconds, between two points", () => {
		const corner: GeoPoint = { latE7: TAXI.latE7, lonE7: PICKUP.lonE7 };
		const leg = {
			points: [TAXI, corner, PICKUP],
			secondsAt: [0, 100, 300],
			metersAt: [0, 1000, 2000],
			onRoads: true,
			startToRoadMeters: 0,
			roadToEndMeters: 0,
		};
		assert.deepEqual(positionAt(leg, 0), TAXI);
		assert.deepEqual(positionAt(leg, 100), corner);
		assert.deepEqual(positionAt(leg, 1000), PICKUP);
		const halfway = positionAt(leg, 200);
		assert.equal(halfway.lonE7, PICKUP.lonE7);
		assert.equal(halfway.latE7, Math.round((corner.latE7 + PICKUP.latE7) / 2));
	});
});

describe("road routes: stops off the road", () => {
	test("times the way to and from the road at the fallback speed when the leg has no road", () => {
		// Both stops snapped onto the same road point: no road stretch to average over
		const roadPoint: GeoPoint = { latE7: 327500000, lonE7: -1171800000 };
		const leg = withStops(PICKUP, DROPOFF, [roadPoint], [], [], 10);
		const offRoadMeters =
			straightLineDistance(PICKUP, roadPoint) +
			straightLineDistance(roadPoint, DROPOFF);
		assert.ok(durationOf(leg) > 0);
		assert.ok(Math.abs(durationOf(leg) - offRoadMeters / 10) < 1e-6);
	});

	test("a leg knows how far its stops lie from the road the service found", async () => {
		const { fetchRoute } = fakeFetch(OSRM_ANSWER);
		const legs = await new OsrmRoadRouter(CONFIG, { fetchRoute }).route([
			TAXI,
			PICKUP,
			DROPOFF,
		]);
		assert.ok(Array.isArray(legs));
		const [toPickup, toDropoff] = legs;
		// OSRM snapped the taxi 0.0001° (about 9 m) and the pickup about 11 m onto the road; the
		// dropoff lies on it
		assert.ok(
			toPickup.startToRoadMeters > 5 && toPickup.startToRoadMeters < 15,
		);
		assert.ok(toPickup.roadToEndMeters > 5 && toPickup.roadToEndMeters < 15);
		assert.equal(toDropoff.roadToEndMeters, 0);
		assert.equal(straightRoute(TAXI, PICKUP, 10).startToRoadMeters, 0);
	});

	test("says where each stop meets the road", async () => {
		const { fetchRoute } = fakeFetch(OSRM_ANSWER);
		const legs = await new OsrmRoadRouter(CONFIG, { fetchRoute }).route([
			TAXI,
			PICKUP,
			DROPOFF,
		]);
		assert.ok(Array.isArray(legs));
		const [toPickup, toDropoff] = legs;
		const [taxi, pickup, dropoff] = roadsideStops(legs);
		// The road points next to the exact stops; the dropoff lies on the road already
		assert.deepEqual(taxi, toPickup.points[1]);
		assert.deepEqual(pickup, toDropoff.points[1]);
		assert.notDeepEqual(pickup, PICKUP);
		assert.deepEqual(dropoff, DROPOFF);
		// A straight leg knows no road: the stops themselves
		assert.deepEqual(roadsideStops([straightRoute(TAXI, PICKUP, 10)]), [
			TAXI,
			PICKUP,
		]);
	});

	test("names the stops that lie too far off the road, by index", () => {
		const leg = (startToRoadMeters: number, roadToEndMeters: number) => ({
			...straightRoute(TAXI, PICKUP, 10),
			startToRoadMeters,
			roadToEndMeters,
		});
		// Pickup and dropoff near the road
		assert.deepEqual(stopsFarFromRoad([leg(10, 20)], 500), []);
		// Pickup 800 m off, dropoff near
		assert.deepEqual(stopsFarFromRoad([leg(800, 20)], 500), [0]);
		// Dropoff 4 km off (out at sea), pickup near
		assert.deepEqual(stopsFarFromRoad([leg(10, 4_000)], 500), [1]);
		// Both
		assert.deepEqual(stopsFarFromRoad([leg(600, 700)], 500), [0, 1]);
		// Three stops: the middle one starts the second leg
		assert.deepEqual(stopsFarFromRoad([leg(0, 900), leg(900, 0)], 500), [1]);
	});
});
