import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Did } from "../../../core/protocol/interfaces/internal/types.js";
import {
	DEFAULT_DEMO_CONFIG,
	type DemoConfig,
} from "../../../demo/autonomous_taxi/config/demo_config.js";
import { connectInMemory } from "../../../demo/autonomous_taxi/demo_connection.js";
import type {
	GeoPoint,
	Ride,
	RiderWaiting,
} from "../../../demo/autonomous_taxi/demo_events.js";
import {
	type DemoNetwork,
	type DemoScenario,
	startDemoNetwork,
} from "../../../demo/autonomous_taxi/demo_network.js";
import { RiderApp } from "../../../demo/autonomous_taxi/rider_app.js";
import {
	NO_ROAD,
	type RoadRoute,
	type RoadRouter,
} from "../../../demo/autonomous_taxi/simulation/road_routes.js";
import type { TaxiFleetConfig } from "../../../demo/autonomous_taxi/simulation/taxi_behavior.js";
import type { HivemindRequester } from "../../../hivemind_sdk/hivemind_requester.js";
import { BALBOA_PARK, LITTLE_ITALY } from "../../coordinator/fixtures.js";
import { readDemoConfig } from "./scenario_ride.js";

// The rider's app. Its road check with a fake route service, without a network: a ride is not
// requested from a place with no road near it, and a place inside a block gets a roadside point.
// Then the app on the in-memory network: it requests a ride, follows it through the task handle
// to its end, selects, cancels, and waits for a free taxi.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Fixtures
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// 0.0007 degrees of latitude are about 78 m, 0.00003 about 3 m
const PICKUP_ROADSIDE: GeoPoint = {
	...LITTLE_ITALY,
	latE7: LITTLE_ITALY.latE7 + 7_000,
};
const DROPOFF_ROADSIDE: GeoPoint = {
	...BALBOA_PARK,
	latE7: BALBOA_PARK.latE7 + 300,
};

// A leg along the roads from the pickup to the dropoff, with each stop that far off the road
function leg(startToRoadMeters: number, roadToEndMeters: number): RoadRoute {
	return {
		points: [LITTLE_ITALY, PICKUP_ROADSIDE, DROPOFF_ROADSIDE, BALBOA_PARK],
		secondsAt: [0, 10, 300, 302],
		metersAt: [0, 78, 3_000, 3_003],
		onRoads: true,
		startToRoadMeters,
		roadToEndMeters,
	};
}

// A route service that answers from a table: for the ride, and for each stop asked for alone
function router(answers: {
	ride: RoadRoute[] | typeof NO_ROAD | undefined;
	pickupAlone?: RoadRoute[] | typeof NO_ROAD;
	dropoffAlone?: RoadRoute[] | typeof NO_ROAD;
}): RoadRouter {
	return {
		route: async ([from, to]) => {
			if (from !== to) {
				return answers.ride;
			}
			return from === LITTLE_ITALY ? answers.pickupAlone : answers.dropoffAlone;
		},
	};
}

// An app that must not reach the network, and what it told the rider
function appWithout(roads: RoadRouter | undefined) {
	const refusals: string[] = [];
	const app = new RiderApp(
		undefined as unknown as HivemindRequester,
		DEFAULT_DEMO_CONFIG,
		roads,
		{
			onRide: () => assert.fail("no ride is requested"),
			onRequesting: () => assert.fail("no request is written"),
			onRefused: (reason) => refusals.push(reason),
		},
	);
	const request = () =>
		app.request({
			pickup: LITTLE_ITALY,
			dropoff: BALBOA_PARK,
			passengers: 1,
			selectionMode: "auto",
			autoSelect: false,
		});
	return { app, refusals, request };
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// The road check
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

test("a ride from a place with no road near it is not requested, and the rider is told which", async () => {
	const { maxOffRoadMeters } = DEFAULT_DEMO_CONFIG;
	const tooFar = maxOffRoadMeters + 1;

	const pickup = appWithout(router({ ride: [leg(tooFar, 0)] }));
	assert.equal(await pickup.request(), undefined);
	assert.deepEqual(pickup.refusals, [
		"No available road found near pickup location",
	]);

	const dropoff = appWithout(router({ ride: [leg(0, tooFar)] }));
	assert.equal(await dropoff.request(), undefined);
	assert.deepEqual(dropoff.refusals, [
		"No available road found near drop-off location",
	]);

	const both = appWithout(router({ ride: [leg(tooFar, tooFar)] }));
	assert.equal(await both.request(), undefined);
	assert.deepEqual(both.refusals, [
		"No available road found near pickup location. No available road found near drop-off location",
	]);
});

test("when no road joins the stops, each is asked for alone to tell which lies too far off", async () => {
	const near = [leg(0, 0)];

	const island = appWithout(
		router({ ride: NO_ROAD, pickupAlone: near, dropoffAlone: NO_ROAD }),
	);
	assert.equal(await island.request(), undefined);
	assert.deepEqual(island.refusals, [
		"No available road found near drop-off location",
	]);

	const apart = appWithout(
		router({ ride: NO_ROAD, pickupAlone: near, dropoffAlone: near }),
	);
	assert.equal(await apart.request(), undefined);
	assert.deepEqual(apart.refusals, [
		"No road connects the pickup and drop-off locations",
	]);
});

test("a place inside a block gets a roadside point, a place at the kerb none", async () => {
	const { roadsideMinMeters } = DEFAULT_DEMO_CONFIG;
	// The pickup lies about 78 m off the road, the dropoff about 3 m
	assert.ok(roadsideMinMeters > 3 && roadsideMinMeters < 78);
	const places = { pickup: LITTLE_ITALY, dropoff: BALBOA_PARK };

	const { app } = appWithout(router({ ride: [leg(78, 3)] }));
	assert.deepEqual(await app.roadsideOf(places), { pickup: PICKUP_ROADSIDE });

	// No route service, or one that does not answer: the app cannot tell
	assert.deepEqual(await appWithout(undefined).app.roadsideOf(places), {});
	assert.deepEqual(
		await appWithout(router({ ride: undefined })).app.roadsideOf(places),
		{},
	);
});

test("the route service is asked once for the same two places, and again once one has moved", async () => {
	let asked = 0;
	const roads = router({ ride: [leg(78, 3)] });
	const { app } = appWithout({
		route: (stops) => {
			asked++;
			return roads.route(stops);
		},
	});
	const places = { pickup: LITTLE_ITALY, dropoff: BALBOA_PARK };

	// The page asks for the roadside points when a place moves, then again for the same places
	await app.roadsideOf(places);
	await app.roadsideOf({ pickup: { ...LITTLE_ITALY }, dropoff: BALBOA_PARK });
	assert.equal(asked, 1);

	await app.roadsideOf({ pickup: PICKUP_ROADSIDE, dropoff: BALBOA_PARK });
	assert.equal(asked, 2);
});

test("the drive between the places comes from the same check, without another request", async () => {
	let asked = 0;
	const roads = router({ ride: [leg(78, 3)] });
	const { app } = appWithout({
		route: (stops) => {
			asked++;
			return roads.route(stops);
		},
	});
	const places = { pickup: LITTLE_ITALY, dropoff: BALBOA_PARK };

	await app.roadsideOf(places);
	// The leg's last second and meter
	assert.deepEqual(await app.tripOf(places), {
		durationSeconds: 302,
		distanceMeters: 3_003,
	});
	assert.equal(asked, 1);

	// No route service, or a ride that would not be requested: no drive to tell of
	assert.equal(await appWithout(undefined).app.tripOf(places), undefined);
	const { maxOffRoadMeters } = DEFAULT_DEMO_CONFIG;
	const far = appWithout(router({ ride: [leg(maxOffRoadMeters + 1, 0)] }));
	assert.equal(await far.app.tripOf(places), undefined);
});

test("with a taxi's place, the same request also tells how long the taxi needs to the pickup", async () => {
	const TAXI: GeoPoint = { latE7: 327_200_000, lonE7: -1_171_700_000 };
	const approach = { ...leg(0, 78), secondsAt: [0, 10, 100, 120] };
	const asked: number[] = [];
	const { app } = appWithout({
		route: async (stops) => {
			asked.push(stops.length);
			return stops.length === 3 ? [approach, leg(78, 3)] : [leg(78, 3)];
		},
	});
	const places = { pickup: LITTLE_ITALY, dropoff: BALBOA_PARK };

	// One request with the taxi in front; the roadside points are the ride's, not the taxi's
	assert.deepEqual(await app.roadsideOf(places, TAXI), {
		pickup: PICKUP_ROADSIDE,
	});
	assert.deepEqual(await app.tripOf(places), {
		durationSeconds: 302,
		distanceMeters: 3_003,
		waitSeconds: 120,
	});
	assert.deepEqual(asked, [3]);

	// Another taxi is nearest now: asked again
	await app.roadsideOf(places, { ...TAXI, latE7: TAXI.latE7 + 1 });
	assert.deepEqual(asked, [3, 3]);
});

test("no road with a taxi's place in front: the ride is asked for alone", async () => {
	const asked: number[] = [];
	const { app } = appWithout({
		route: async (stops) => {
			asked.push(stops.length);
			return stops.length === 3 ? NO_ROAD : [leg(78, 3)];
		},
	});
	const places = { pickup: LITTLE_ITALY, dropoff: BALBOA_PARK };

	await app.roadsideOf(places, { latE7: 0, lonE7: 0 });

	assert.deepEqual(await app.tripOf(places), {
		durationSeconds: 302,
		distanceMeters: 3_003,
	});
	assert.deepEqual(asked, [3, 2]);
});

test("a check the route service did not answer is not kept", async () => {
	let asked = 0;
	const { app } = appWithout({
		route: async () => {
			asked++;
			return undefined;
		},
	});
	const places = { pickup: LITTLE_ITALY, dropoff: BALBOA_PARK };

	await app.roadsideOf(places);
	await app.roadsideOf(places);

	assert.equal(asked, 2);
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// On the network
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The demo's scenario on the in-memory network, with taxis sped up as in demo_network.test.ts,
// and an app on it that keeps every state of the ride it shows the rider, and what it says about
// waiting for a taxi. answerWindowMs: every zone's answer window, if given
async function appOnNetwork(
	t: TestContext,
	config: DemoConfig,
	answerWindowMs?: number,
) {
	const fleet = await readDemoConfig<TaxiFleetConfig>("taxi_fleet.json");
	const scenario = await readDemoConfig<DemoScenario>("scenario.json");
	if (answerWindowMs !== undefined) {
		for (const owner of scenario.feedOwners) {
			for (const feed of owner.feeds) {
				feed.declaration = { ...feed.declaration, answerWindowMs };
			}
		}
	}
	const errors: unknown[] = [];
	const onError = (error: unknown) => errors.push(error);
	// Short assignment rounds, so a ride does not wait for the demo's 10 s ones
	const connection = await connectInMemory(
		{ ...config, assignmentIntervalMs: 200 },
		{ onProtocolLog: () => {}, onError },
	);
	let world: DemoNetwork;
	try {
		world = await startDemoNetwork(
			connection,
			{ ...fleet, timeScale: 10_000, tickMs: 5 },
			scenario,
			new Map<Did, string>(),
			{ onMove: () => {}, onCall: () => {}, onError },
		);
	} catch (error) {
		await connection.stop();
		throw error;
	}
	t.after(() => world.stop());

	const rides: Ride[] = [];
	const waits: (RiderWaiting | undefined)[] = [];
	const retries: Promise<Ride>[] = [];
	let requesting = 0;
	const app = new RiderApp(world.rider.client, config, undefined, {
		onRide: (ride) => rides.push(ride),
		onRequesting: () => {
			requesting++;
		},
		onRefused: (reason) => assert.fail(reason),
		onWaiting: (waiting) => waits.push(waiting),
		onRetry: (ended) => retries.push(ended),
		onError,
	});
	const { pickup, dropoff, passengers } = scenario.rider;
	return {
		app,
		world,
		rides,
		waits,
		retries,
		errors,
		requesting: () => requesting,
		places: { pickup, dropoff, passengers },
	};
}

// Resolves once the app has shown the rider a ride that fits
async function shown(
	rides: Ride[],
	fits: (ride: Ride) => boolean,
): Promise<Ride> {
	for (;;) {
		const ride = rides.find(fits);
		if (ride !== undefined) {
			return ride;
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

test("the app requests a ride, selects the best option and follows the ride to its end", async (t) => {
	const { app, world, rides, errors, requesting, places } = await appOnNetwork(
		t,
		{ ...DEFAULT_DEMO_CONFIG, selectionDelayMs: 10 },
	);

	const started = await app.request({
		...places,
		selectionMode: "choose",
		autoSelect: true,
	});
	assert.ok(started !== undefined);
	assert.equal(requesting(), 1);

	// One ride at a time
	await assert.rejects(
		app.request({ ...places, selectionMode: "auto", autoSelect: false }),
		/A ride is under way/,
	);

	const ride = await started.ended;
	assert.equal(ride.phase, "completed");
	assert.equal(ride.progress, "completed");
	assert.equal(ride.selectionMode, "choose");
	// On the way the taxi said when it would arrive; its last report says so no more
	assert.ok(rides.some(({ progressEta }) => progressEta !== undefined));
	assert.equal(ride.progressEta, undefined);
	assert.ok(world.taxis.some(({ did }) => did === ride.assignedAgent));
	// The terms come from the signed assignment
	assert.ok(ride.terms !== undefined && ride.terms.priceMinor > 0);

	// On the way there the rider saw the ranked options, each with its pickup time and price
	const choosing = rides.find(({ phase }) => phase === "awaitingSelection");
	assert.ok(choosing !== undefined && choosing.options.length > 0);
	for (const option of choosing.options) {
		assert.ok(option.pickupEtaSeconds !== undefined);
		assert.ok(option.priceMinor !== undefined);
	}
	assert.deepEqual(errors, []);
});

test("the rider selects an option, or cancels the ride", async (t) => {
	const { app, rides, errors, places } = await appOnNetwork(
		t,
		DEFAULT_DEMO_CONFIG,
	);
	const request = {
		...places,
		selectionMode: "choose",
		autoSelect: false,
	} as const;

	// 1. Cancelled while the options wait for the rider
	const first = await app.request(request);
	assert.ok(first !== undefined);
	const waiting = await shown(
		rides,
		({ phase }) => phase === "awaitingSelection",
	);
	await assert.rejects(
		app.cancel("another task"),
		/No ride another task under way/,
	);
	await app.cancel(waiting.taskId);
	assert.equal((await first.ended).phase, "cancelled");

	// 2. The next ride, with the option the rider picks: the last of those shown
	const second = await app.request(request);
	assert.ok(second !== undefined);
	const choosing = await shown(
		rides,
		({ taskId, phase }) =>
			taskId !== waiting.taskId && phase === "awaitingSelection",
	);
	const picked = choosing.options.at(-1);
	assert.ok(picked !== undefined);
	await app.select(choosing.taskId, picked.optionId);

	const ride = await second.ended;
	assert.equal(ride.phase, "completed");
	assert.equal(ride.assignedAgent, picked.agent);
	assert.deepEqual(errors, []);
});

test("a rider who waits for a free taxi gets one once a taxi may answer again", async (t) => {
	const { app, world, rides, waits, retries, errors, places } =
		await appOnNetwork(t, { ...DEFAULT_DEMO_CONFIG, waitRetryMs: 50 }, 200);
	const request = {
		...places,
		selectionMode: "auto",
		autoSelect: false,
	} as const;

	// 1. Every operator's payment failed, so no taxi may answer: the request ends without offers
	for (const { did } of world.operators) {
		await world.setOperatorSuspended(did, true);
	}
	const first = await app.request(request);
	assert.ok(first !== undefined);
	assert.equal((await first.ended).phase, "noOffers");
	assert.equal(app.placesLocked, false);

	// 2. The rider waits: the places are fixed, and the app requests the ride again, still in vain
	app.waitForTaxi(places);
	assert.equal(app.placesLocked, true);
	assert.equal(waits[0]?.tries, 0);
	assert.ok(waits[0]?.nextTryAt !== undefined);
	while (retries.length === 0) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.equal((await retries[0]).phase, "noOffers");

	// 3. The operators pay again: a later request gets a taxi, and the waiting ends with it. At this
	//    speed the ride can be over before the rider first reads its task space, so the rider may
	//    never see the assigned phase itself: the ride names its taxi either way
	for (const { did } of world.operators) {
		await world.setOperatorSuspended(did, false);
	}
	const assigned = await shown(
		rides,
		({ assignedAgent }) => assignedAgent !== undefined,
	);
	assert.notEqual(assigned.taskId, rides[0].taskId);
	const ride = await retries.at(-1);
	assert.equal(ride?.phase, "completed");
	assert.equal(waits.at(-1), undefined);
	assert.equal(app.placesLocked, false);
	assert.deepEqual(errors, []);
});

test("a rider who stops waiting gets no more requests", async (t) => {
	const { app, world, waits, retries, errors, places } = await appOnNetwork(
		t,
		{ ...DEFAULT_DEMO_CONFIG, waitRetryMs: 5_000 },
		200,
	);
	for (const { did } of world.operators) {
		await world.setOperatorSuspended(did, true);
	}
	const first = await app.request({
		...places,
		selectionMode: "auto",
		autoSelect: false,
	});
	assert.equal((await first?.ended)?.phase, "noOffers");

	app.waitForTaxi(places);
	await app.stopWaiting();
	assert.equal(app.placesLocked, false);
	assert.equal(waits.at(-1), undefined);
	assert.deepEqual(retries, []);
	assert.deepEqual(errors, []);
});
