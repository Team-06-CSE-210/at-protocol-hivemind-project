import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { before, describe, test } from "node:test";
import type { OfferAnswer } from "../../../core/protocol/interfaces/internal/client_lib.js";
import type {
	AgentProgress,
	Assignment,
	Dispatch,
	Draft,
	GeoPoint,
	TypedObject,
} from "../../../core/protocol/interfaces/internal/types.js";
import { rideTaskType } from "../../../core/protocol/type_definition/task_types/taxi_ride.js";
import type { Coverage } from "../../../demo/autonomous_taxi/demo_events.js";
import {
	HomeArea,
	pointAt,
} from "../../../demo/autonomous_taxi/simulation/home_area.js";
import {
	NO_ROAD,
	type RoadRoute,
	type RoadRouter,
	straightLineDistance,
} from "../../../demo/autonomous_taxi/simulation/road_routes.js";
import {
	TaxiBehavior,
	type TaxiConfig,
	type TaxiFleetConfig,
	type TaxiSimulationOptions,
} from "../../../demo/autonomous_taxi/simulation/taxi_behavior.js";

// The demo taxi on its own: no network, no coordinator, simulated time that does not wait.

const LITTLE_ITALY = { latE7: 327254000, lonE7: -1171683000 };
const BALBOA_PARK = { latE7: 327341000, lonE7: -1171446000 };
const LOS_ANGELES = { latE7: 340522000, lonE7: -1182437000 };

let fleet: TaxiFleetConfig;
let downtownTaxi: TaxiConfig;

before(async () => {
	const file = path.join(
		process.cwd(),
		"demo/autonomous_taxi/config/taxi_fleet.json",
	);
	fleet = JSON.parse(await readFile(file, "utf8")) as TaxiFleetConfig;
	downtownTaxi = fleet.vehicles[0];
});

// Simulation that never really sleeps
function instantSimulation(
	overrides: Partial<TaxiSimulationOptions> = {},
): TaxiSimulationOptions {
	return {
		timeScale: fleet.timeScale,
		tickMs: fleet.tickMs,
		roadDistanceFactor: fleet.roadDistanceFactor,
		offerReserveMs: fleet.offerReserveMs,
		sleep: async () => {},
		now: () => new Date("2026-11-05T12:00:00Z"),
		...overrides,
	};
}

// The exact request, and the dispatch the coordinator would send for it (coarsened)
function rideRequest(pickup: GeoPoint, dropoff: GeoPoint, passengers = 1) {
	return {
		$type: "com.hivemind-network.mobility.ride#request",
		pickup,
		dropoff,
		passengers,
	} as const;
}

const DISPATCH_RESPOND_BY = "2026-11-05T12:00:30.000Z";

function dispatchFor(request: ReturnType<typeof rideRequest>): Dispatch {
	return {
		$type: "com.hivemind-network.coordinator.dispatch",
		taskId: "testtask",
		payload: rideTaskType.coarsen(request) as unknown as TypedObject,
		respondBy: DISPATCH_RESPOND_BY,
		createdAt: "2026-11-05T12:00:00.000Z",
	} as Dispatch;
}

function assignmentFor(request: ReturnType<typeof rideRequest>): Assignment {
	return {
		$type: "com.hivemind-network.coordinator.assignment",
		taskId: "testtask",
		agent: "did:example:taxi",
		requester: "did:example:rider",
		request: request as unknown as TypedObject,
		terms: {} as TypedObject,
		issuedAt: "2026-11-05T12:00:05.000Z",
		attestation: {},
	} as unknown as Assignment;
}

// A route from start to end around one corner (start's latitude, end's longitude), each half
// taking half the time: what a router could answer for a city block
const CORNER_ROUTE_SECONDS = 200;
const CORNER_ROUTE_METERS = 2000;

function cornerOf(start: GeoPoint, end: GeoPoint): GeoPoint {
	return { latE7: start.latE7, lonE7: end.lonE7 };
}

function cornerRoute(start: GeoPoint, end: GeoPoint): RoadRoute {
	return {
		points: [start, cornerOf(start, end), end],
		secondsAt: [0, CORNER_ROUTE_SECONDS / 2, CORNER_ROUTE_SECONDS],
		metersAt: [0, CORNER_ROUTE_METERS / 2, CORNER_ROUTE_METERS],
		onRoads: true,
		startToRoadMeters: 0,
		roadToEndMeters: 0,
	};
}

function sameSpot(a: GeoPoint, b: GeoPoint): boolean {
	return a.latE7 === b.latE7 && a.lonE7 === b.lonE7;
}

function expectDecline(answer: OfferAnswer, reason: string): void {
	assert.equal(answer.decision, "decline");
	assert.equal(answer.decision === "decline" && answer.declineReason, reason);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Dispatches
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("taxi behavior: answering dispatches", () => {
	test("offers a nearby ride with a valid ride offer", async () => {
		const taxi = new TaxiBehavior(downtownTaxi, instantSimulation());
		const request = rideRequest(LITTLE_ITALY, BALBOA_PARK, 2);
		const answer = await taxi.onDispatch(dispatchFor(request));

		assert.equal(answer.decision, "accept");
		if (answer.decision !== "accept") {
			return;
		}
		// The coordinator's module must accept what the taxi offers
		const offer = rideTaskType.parseOffer(
			answer.payload,
			rideTaskType.parseRequest(request as unknown as TypedObject),
		);
		assert.ok(offer.pickupEtaSeconds > 0);
		assert.ok(offer.price.amountMinor > downtownTaxi.pricing.baseFareMinor);
		assert.equal(offer.price.currency, "USD");
		assert.equal(answer.snapshot?.operationalStatus, "available");
	});

	test("answers a short ride whose dispatch rounds pickup and dropoff together", async () => {
		const taxi = new TaxiBehavior(downtownTaxi, instantSimulation());
		const nextDoor = {
			latE7: LITTLE_ITALY.latE7 + 2000,
			lonE7: LITTLE_ITALY.lonE7,
		};
		const answer = await taxi.onDispatch(
			dispatchFor(rideRequest(LITTLE_ITALY, nextDoor)),
		);
		assert.equal(answer.decision, "accept");
	});

	test("declines a pickup beyond its range", async () => {
		const taxi = new TaxiBehavior(downtownTaxi, instantSimulation());
		const answer = await taxi.onDispatch(
			dispatchFor(rideRequest(LOS_ANGELES, LITTLE_ITALY)),
		);
		expectDecline(answer, "outOfArea");
	});

	test("declines more passengers than seats", async () => {
		const taxi = new TaxiBehavior(downtownTaxi, instantSimulation());
		const answer = await taxi.onDispatch(
			dispatchFor(rideRequest(LITTLE_ITALY, BALBOA_PARK, 7)),
		);
		expectDecline(answer, "insufficientCapacity");
	});

	test("declines other task types", async () => {
		const taxi = new TaxiBehavior(downtownTaxi, instantSimulation());
		const dispatch = {
			...dispatchFor(rideRequest(LITTLE_ITALY, BALBOA_PARK)),
			payload: { $type: "com.hivemind-network.delivery.parcel#request" },
		} as unknown as Dispatch;
		expectDecline(await taxi.onDispatch(dispatch), "other");
	});

	test("with a router, answers first with a quick estimate in straight lines, asking the router nothing", async () => {
		const asked: GeoPoint[][] = [];
		const routed = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({
				router: {
					route: async (stops) => {
						asked.push(stops);
						return undefined;
					},
				},
			}),
		);
		const plain = new TaxiBehavior(downtownTaxi, instantSimulation());
		const dispatch = dispatchFor(rideRequest(LITTLE_ITALY, BALBOA_PARK));

		const quick = await routed.onDispatch(dispatch);
		const precise = await plain.onDispatch(dispatch);
		assert.deepEqual(asked, []);
		assert.equal(quick.decision === "accept" && quick.precision, "quick");
		// Without a router the same straight estimate is all the taxi can do: its precise offer
		assert.equal(precise.decision === "accept" && precise.precision, undefined);
		assert.deepEqual(
			quick.decision === "accept" && quick.payload,
			precise.decision === "accept" && precise.payload,
		);
	});

	test("gives its precise offer by the refinement's respondBy, not the dispatch's", async () => {
		let asked = false;
		const taxi = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({
				router: {
					route: async () => {
						asked = true;
						return undefined;
					},
				},
			}),
		);
		// The dispatch's respondBy is far, the refinement's within offerReserveMs
		const dispatch: Dispatch = {
			...dispatchFor(rideRequest(LITTLE_ITALY, BALBOA_PARK)),
			refine: {
				agents: ["did:example:taxi"],
				respondBy: "2026-11-05T12:00:01.000Z",
			},
		};
		const answer = await taxi.onRefine(dispatch);
		assert.equal(asked, false);
		assert.equal(answer.decision, "accept");
	});

	test("prices its precise offer along the roads when the router answers in time", async () => {
		const asked: GeoPoint[][] = [];
		const taxi = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({
				router: {
					route: async (stops) => {
						asked.push(stops);
						return stops
							.slice(1)
							.map((stop, index) => cornerRoute(stops[index], stop));
					},
				},
			}),
		);
		const request = rideRequest(LITTLE_ITALY, BALBOA_PARK);
		const dispatch = dispatchFor(request);
		const answer = await taxi.onRefine(dispatch);

		assert.equal(answer.decision, "accept");
		if (answer.decision !== "accept") {
			return;
		}
		// One request, for the coarsened stops the dispatch shows
		const shown = dispatch.payload as unknown as ReturnType<typeof rideRequest>;
		assert.deepEqual(asked, [
			[downtownTaxi.start, shown.pickup, shown.dropoff],
		]);
		// Each corner leg: CORNER_ROUTE_METERS and CORNER_ROUTE_SECONDS
		const offer = rideTaskType.parseOffer(
			answer.payload,
			rideTaskType.parseRequest(request as unknown as TypedObject),
		);
		const { pricing } = downtownTaxi;
		assert.equal(offer.pickupEtaSeconds, CORNER_ROUTE_SECONDS);
		assert.equal(offer.tripDurationSeconds, CORNER_ROUTE_SECONDS);
		assert.equal(offer.tripDistanceMeters, CORNER_ROUTE_METERS);
		assert.equal(
			offer.price.amountMinor,
			Math.round(
				pricing.baseFareMinor +
					(pricing.perKilometerMinor * CORNER_ROUTE_METERS) / 1000 +
					(pricing.perMinuteMinor * CORNER_ROUTE_SECONDS) / 60,
			),
		);
	});

	test("estimates its precise offer in straight lines when it is due too soon for the router", async () => {
		let asked = false;
		const routed = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({
				router: {
					route: async () => {
						asked = true;
						return undefined;
					},
				},
			}),
		);
		const plain = new TaxiBehavior(downtownTaxi, instantSimulation());
		const request = rideRequest(LITTLE_ITALY, BALBOA_PARK);
		// Due in one second, within offerReserveMs
		const soon = {
			...dispatchFor(request),
			respondBy: "2026-11-05T12:00:01.000Z",
		} as Dispatch;

		const answer = await routed.onRefine(soon);
		assert.equal(asked, false);
		assert.deepEqual(answer, await plain.onDispatch(soon));
	});

	test("declines when the road to the pickup is longer than its range", async () => {
		const taxi = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({
				router: {
					// A detour twice the taxi's range
					route: async (stops) =>
						stops.slice(1).map((stop, index) => ({
							...cornerRoute(stops[index], stop),
							metersAt: [0, 1, 2 * downtownTaxi.maxPickupDistanceMeters],
						})),
				},
			}),
		);
		expectDecline(
			await taxi.onRefine(dispatchFor(rideRequest(LITTLE_ITALY, BALBOA_PARK))),
			"outOfArea",
		);
	});

	test("declines, and does not offer, when the router finds no road to the pickup", async () => {
		const taxi = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({ router: { route: async () => NO_ROAD } }),
		);
		expectDecline(
			await taxi.onRefine(dispatchFor(rideRequest(LITTLE_ITALY, BALBOA_PARK))),
			"outOfArea",
		);
	});

	test("declines as busy when it takes a ride while asking the router", async () => {
		let answerRoute = (_legs: RoadRoute[]) => {};
		let asked = () => {};
		const routeAsked = new Promise<void>((resolve) => {
			asked = resolve;
		});
		const taxi = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({
				router: {
					route: () =>
						new Promise((resolve) => {
							answerRoute = resolve;
							asked();
						}),
				},
				// Hold the ride on its first tick
				sleep: () => new Promise(() => {}),
			}),
		);
		const request = rideRequest(LITTLE_ITALY, BALBOA_PARK);
		const answering = taxi.onRefine(dispatchFor(request));
		await routeAsked;
		// An assignment arrives while the offer waits for the router
		void taxi.onAssignment(assignmentFor(request), async () => {});
		answerRoute([
			cornerRoute(downtownTaxi.start, LITTLE_ITALY),
			cornerRoute(LITTLE_ITALY, BALBOA_PARK),
		]);
		expectDecline(await answering, "busy");
	});

	test("calls off the router's request when the precise offer is due", async () => {
		let signal: AbortSignal | undefined;
		const taxi = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({
				router: {
					route: (_stops, given) => {
						signal = given;
						// Never answers
						return new Promise(() => {});
					},
				},
				// The offer is due offerReserveMs + 20 ms from now
				now: () =>
					new Date(Date.parse(DISPATCH_RESPOND_BY) - fleet.offerReserveMs - 20),
			}),
		);
		const answer = await taxi.onRefine(
			dispatchFor(rideRequest(LITTLE_ITALY, BALBOA_PARK)),
		);
		assert.equal(answer.decision, "accept");
		assert.equal(signal?.aborted, true);
	});

	test("with a route service of its own, prices its first offer along the roads at once", async () => {
		const estimated: GeoPoint[][] = [];
		let routed = false;
		const taxi = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({
				router: {
					unmetered: true,
					// An offer needs the legs' totals only, never the way
					route: async () => {
						routed = true;
						return undefined;
					},
					estimate: async (stops) => {
						estimated.push(stops);
						return stops.slice(1).map(() => ({
							meters: CORNER_ROUTE_METERS,
							seconds: CORNER_ROUTE_SECONDS,
						}));
					},
				},
			}),
		);
		const request = rideRequest(LITTLE_ITALY, BALBOA_PARK);
		const dispatch = dispatchFor(request);
		const answer = await taxi.onDispatch(dispatch);

		assert.equal(answer.decision, "accept");
		if (answer.decision !== "accept") {
			return;
		}
		// Precise, so the coordinator has nothing to ask again (ADR-013)
		assert.equal(answer.precision, undefined);
		assert.equal(routed, false);
		const shown = dispatch.payload as unknown as ReturnType<typeof rideRequest>;
		assert.deepEqual(estimated, [
			[downtownTaxi.start, shown.pickup, shown.dropoff],
		]);
		const offer = rideTaskType.parseOffer(
			answer.payload,
			rideTaskType.parseRequest(request as unknown as TypedObject),
		);
		assert.equal(offer.pickupEtaSeconds, CORNER_ROUTE_SECONDS);
		assert.equal(offer.tripDurationSeconds, CORNER_ROUTE_SECONDS);
		assert.equal(offer.tripDistanceMeters, CORNER_ROUTE_METERS);
	});

	test("with a route service of its own that does not answer, offers the quick estimate", async () => {
		const own = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({
				router: {
					unmetered: true,
					route: async () => undefined,
					estimate: async () => undefined,
				},
			}),
		);
		const metered = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({ router: { route: async () => undefined } }),
		);
		const dispatch = dispatchFor(rideRequest(LITTLE_ITALY, BALBOA_PARK));

		// The same quick offer as with a metered service, so the coordinator may still ask for a
		// precise one once the service is back
		const answer = await own.onDispatch(dispatch);
		assert.equal(answer.decision === "accept" && answer.precision, "quick");
		assert.deepEqual(answer, await metered.onDispatch(dispatch));
	});

	test("with a route service of its own, declines a ride no road leads to", async () => {
		const taxi = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({
				router: {
					unmetered: true,
					route: async () => NO_ROAD,
					estimate: async () => NO_ROAD,
				},
			}),
		);
		expectDecline(
			await taxi.onDispatch(
				dispatchFor(rideRequest(LITTLE_ITALY, BALBOA_PARK)),
			),
			"outOfArea",
		);
	});

	test("declines while busy with a ride", async () => {
		// Hold the taxi on its first tick until the test lets it go
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const taxi = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({ sleep: () => held }),
		);
		const request = rideRequest(LITTLE_ITALY, BALBOA_PARK);
		const ride = taxi.onAssignment(assignmentFor(request), async () => {});

		expectDecline(await taxi.onDispatch(dispatchFor(request)), "busy");
		release();
		await ride;
		assert.equal(
			(await taxi.onDispatch(dispatchFor(request))).decision,
			"accept",
		);
	});
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Assignments
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("taxi behavior: carrying out a ride", () => {
	test("reports every status in order and ends at the exact dropoff", async () => {
		const reports: Draft<AgentProgress>[] = [];
		const moves: GeoPoint[] = [];
		const taxi = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({ onMove: (position) => moves.push(position) }),
		);
		const request = rideRequest(LITTLE_ITALY, BALBOA_PARK);

		await taxi.onAssignment(assignmentFor(request), async (progress) => {
			reports.push(progress);
		});

		assert.deepEqual(
			reports.map((report) => report.status),
			["accepted", "enRoute", "arrived", "inProgress", "completed"],
		);
		assert.deepEqual(reports[2].position, LITTLE_ITALY);
		assert.deepEqual(taxi.currentPosition, BALBOA_PARK);
		assert.ok(moves.length > 2, "moves in several steps");
		assert.ok(reports[1].eta && reports[1].eta > "2026-11-05T12:00:00.000Z");
	});

	test("a ride that is ended stops where it is, reports nothing more and leaves the taxi free", async () => {
		const reports: Draft<AgentProgress>[] = [];
		const request = rideRequest(LITTLE_ITALY, BALBOA_PARK);
		const assignment = assignmentFor(request);
		const taxi: TaxiBehavior = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({
				// The rider cancels while the taxi drives to the pickup; another task's end is not its
				onMove: () => {
					taxi.endRide("anothertask");
					if (reports.at(-1)?.status === "enRoute") {
						taxi.endRide(assignment.taskId);
					}
				},
			}),
		);

		await taxi.onAssignment(assignment, async (progress) => {
			reports.push(progress);
		});

		assert.deepEqual(
			reports.map((report) => report.status),
			["accepted", "enRoute"],
		);
		assert.notDeepEqual(taxi.currentPosition, LITTLE_ITALY);
		// Free again: it answers the next dispatch
		const answer = await taxi.onDispatch(dispatchFor(request));
		assert.equal(answer.decision, "accept");
	});

	test("a ride ended before the taxi set off ends quietly, though the task takes no more reports", async () => {
		const reports: string[] = [];
		const request = rideRequest(LITTLE_ITALY, BALBOA_PARK);
		const assignment = assignmentFor(request);
		const taxi: TaxiBehavior = new TaxiBehavior(
			downtownTaxi,
			instantSimulation(),
		);

		// The task ends right after the first report; from then on it refuses every report
		await taxi.onAssignment(assignment, async (progress) => {
			if (reports.length > 0) {
				throw new Error("the task has ended");
			}
			reports.push(progress.status);
			taxi.endRide(assignment.taskId);
		});

		assert.deepEqual(reports, ["accepted"]);
		const answer = await taxi.onDispatch(dispatchFor(request));
		assert.equal(answer.decision, "accept");
	});

	test("a timer that fires late does not make the ride longer than its legs say", async () => {
		// A clock the sleep moves on: by the tick, or by twice the tick for a late timer
		const rideWith = async (lateBy: number) => {
			let clock = Date.parse("2026-11-05T12:00:00Z");
			const began = clock;
			const taxi = new TaxiBehavior(
				downtownTaxi,
				instantSimulation({
					boardingSeconds: 0,
					alightingSeconds: 0,
					sleep: async (milliseconds) => {
						clock += milliseconds * lateBy;
					},
					now: () => new Date(clock),
				}),
			);
			await taxi.onAssignment(
				assignmentFor(rideRequest(LITTLE_ITALY, BALBOA_PARK)),
				async () => {},
			);
			return clock - began;
		};

		const onTime = await rideWith(1);
		const late = await rideWith(2);

		// The same ride takes the same time by the clock, to within the last tick of each leg
		assert.ok(
			Math.abs(late - onTime) <= 4 * fleet.tickMs,
			`${late} vs ${onTime}`,
		);
	});

	test("follows the router's course at its times and shows the way ahead", async () => {
		const reports: Draft<AgentProgress>[] = [];
		const moves: GeoPoint[] = [];
		const courses: { points: GeoPoint[]; onRoads: boolean; legEnd: number }[] =
			[];
		const asked: GeoPoint[][] = [];
		const taxi = new TaxiBehavior(
			downtownTaxi,
			instantSimulation({
				router: {
					route: async (stops) => {
						asked.push(stops);
						return stops
							.slice(1)
							.map((stop, index) => cornerRoute(stops[index], stop));
					},
				},
				onMove: (position) => moves.push(position),
				onCourse: (points, onRoads, legEnd) =>
					courses.push({ points, onRoads, legEnd }),
			}),
		);
		const request = rideRequest(LITTLE_ITALY, BALBOA_PARK);

		await taxi.onAssignment(assignmentFor(request), async (progress) => {
			reports.push(progress);
		});

		// One request for both legs, from where the taxi stood
		assert.deepEqual(asked, [[downtownTaxi.start, LITTLE_ITALY, BALBOA_PARK]]);
		// It drives through each leg's corner and ends at the exact stops
		assert.ok(
			moves.some((move) => sameSpot(move, cornerOf(LITTLE_ITALY, BALBOA_PARK))),
		);
		assert.deepEqual(reports[2].position, LITTLE_ITALY);
		assert.deepEqual(taxi.currentPosition, BALBOA_PARK);
		// Each leg takes CORNER_ROUTE_SECONDS of simulated time: the ETA is that over timeScale
		const now = Date.parse("2026-11-05T12:00:00Z");
		const legMs = (CORNER_ROUTE_SECONDS * 1000) / fleet.timeScale;
		assert.equal(Date.parse(reports[1].eta ?? ""), now + legMs);
		assert.equal(Date.parse(reports[3].eta ?? ""), now + legMs);
		// The way ahead: both legs, then the second, then nothing; each time the current leg ends
		// at its corner route's last point
		assert.deepEqual(
			courses.map(({ points, onRoads, legEnd }) => [
				points.length,
				onRoads,
				legEnd,
			]),
			[
				[5, true, 2],
				[3, true, 2],
				[0, false, 0],
			],
		);
		assert.deepEqual(courses[0].points[courses[0].legEnd], LITTLE_ITALY);
		assert.deepEqual(courses[1].points.at(-1), BALBOA_PARK);
	});

	test("drives in straight lines when the router cannot answer or finds no road", async () => {
		for (const answer of [undefined, NO_ROAD] as const) {
			const reports: Draft<AgentProgress>[] = [];
			const courses: { points: GeoPoint[]; onRoads: boolean }[] = [];
			const taxi = new TaxiBehavior(
				downtownTaxi,
				instantSimulation({
					router: { route: async () => answer },
					onCourse: (points, onRoads) => courses.push({ points, onRoads }),
				}),
			);
			const request = rideRequest(LITTLE_ITALY, BALBOA_PARK);

			await taxi.onAssignment(assignmentFor(request), async (progress) => {
				reports.push(progress);
			});
			assert.equal(reports.at(-1)?.status, "completed", String(answer));
			assert.deepEqual(taxi.currentPosition, BALBOA_PARK);
			assert.deepEqual(courses[0], {
				points: [downtownTaxi.start, LITTLE_ITALY, BALBOA_PARK],
				onRoads: false,
			});
		}
	});

	test("reports failed when the assignment carries no valid ride", async () => {
		const reports: Draft<AgentProgress>[] = [];
		const taxi = new TaxiBehavior(downtownTaxi, instantSimulation());
		const broken = {
			...assignmentFor(rideRequest(LITTLE_ITALY, BALBOA_PARK)),
			request: { $type: "com.hivemind-network.mobility.ride#request" },
		} as unknown as Assignment;

		await taxi.onAssignment(broken, async (progress) => {
			reports.push(progress);
		});
		assert.deepEqual(
			reports.map((report) => report.status),
			["failed"],
		);
		assert.deepEqual(taxi.currentPosition, downtownTaxi.start);
	});
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Cruising in the home area
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("taxi behavior: cruising in its zones", () => {
	// A zone of 2 km around Little Italy
	const zone: Coverage = {
		$type: "com.hivemind-network.defs#geoCircle",
		center: LITTLE_ITALY,
		radiusMeters: 2_000,
	};
	const cruise = {
		radiusMeters: 500,
		tickMs: 250,
		speedFactor: 0.5,
		maxRounds: 1,
	};

	// Let the cruising taxi's detached steps run: the simulation never really sleeps
	const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

	// Each leg along the roads: straight here, with two points between its stops, 60 s and 450 m
	const straightRoads = (onAsk: () => void): RoadRouter => ({
		route: async (stops) => {
			onAsk();
			return stops.slice(1).map((end, index) => {
				const start = stops[index];
				const at = (share: number) => ({
					latE7: Math.round(start.latE7 + (end.latE7 - start.latE7) * share),
					lonE7: Math.round(start.lonE7 + (end.lonE7 - start.lonE7) * share),
				});
				return {
					points: [start, at(1 / 3), at(2 / 3), end],
					secondsAt: [0, 20, 40, 60],
					metersAt: [0, 150, 300, 450],
					onRoads: true,
					startToRoadMeters: 0,
					roadToEndMeters: 0,
				};
			});
		},
	});

	test("a free taxi outside its zones drives back in before it cruises", async () => {
		const home = new HomeArea([zone]);
		const outside = pointAt(LITTLE_ITALY, 3_500, Math.PI / 2);
		const moves: GeoPoint[] = [];
		const behavior = new TaxiBehavior(
			{ ...downtownTaxi, start: outside },
			instantSimulation({
				home,
				// No round left: only the way back is driven
				cruise: { config: cruise, budget: { roundsLeft: 0 } },
				onMove: (position) => moves.push(position),
			}),
		);

		behavior.startCruising();
		await settle();

		assert.ok(moves.length > 1);
		assert.equal(home.contains(behavior.currentPosition), true);
		assert.ok(home.edgeScore(behavior.currentPosition) >= 0.5);
		behavior.stop();
	});

	test("once the rounds are spent, a free taxi drives the roads it last drove again, without a request", async () => {
		const home = new HomeArea([zone]);
		let asked = 0;
		const router = straightRoads(() => {
			asked++;
		});
		const moves: GeoPoint[] = [];
		const behavior = new TaxiBehavior(
			{ ...downtownTaxi, start: LITTLE_ITALY },
			instantSimulation({
				home,
				router,
				cruise: { config: cruise, budget: { roundsLeft: 1 } },
				onMove: (position) => moves.push(position),
				// Steps that let the test run between them
				sleep: () => new Promise((resolve) => setImmediate(resolve)),
			}),
		);

		// The one round the budget allows, then another start with none left
		behavior.startCruising();
		await settle();
		const afterRound = moves.length;
		behavior.startCruising();
		await settle();

		assert.equal(asked, 1);
		assert.ok(afterRound > 0);
		assert.ok(moves.length > afterRound);
		assert.ok(moves.every((move) => home.contains(move)));
		behavior.stop();
	});

	test("a taxi that parked midway goes on from there once the rounds are spent, without a jump", async (t) => {
		const home = new HomeArea([zone]);
		const moves: GeoPoint[] = [];
		let parkedAt: GeoPoint | undefined;
		const behavior: TaxiBehavior = new TaxiBehavior(
			{ ...downtownTaxi, start: LITTLE_ITALY },
			instantSimulation({
				home,
				router: straightRoads(() => {}),
				cruise: { config: cruise, budget: { roundsLeft: 1 } },
				onMove: (position) => {
					moves.push(position);
					// Many people came: it parks well along its round, far from where the round ends
					if (moves.length === 40) {
						behavior.park();
						parkedAt = position;
					}
				},
				sleep: () => new Promise((resolve) => setImmediate(resolve)),
			}),
		);
		// Stopped even if a check fails, or the taxi would keep the test running
		t.after(() => behavior.stop());

		behavior.startCruising();
		await settle();
		assert.ok(parkedAt !== undefined);
		assert.equal(moves.length, 40);
		// The round ends where it began; the taxi stopped far from there
		assert.ok(straightLineDistance(parkedAt, LITTLE_ITALY) > 200);

		// The people left: no round left, so it drives the same roads again, from where it stands
		behavior.startCruising();
		await settle();
		const [first] = moves.slice(40);
		assert.ok(first !== undefined);
		assert.ok(
			straightLineDistance(first, parkedAt) < 20,
			`${straightLineDistance(first, parkedAt)} m from where it parked`,
		);
	});

	test("near its zone's border, a taxi's round turns well inside the zone", async () => {
		const home = new HomeArea([zone]);
		const nearBorder = pointAt(LITTLE_ITALY, 1_900, 0);
		const asked: GeoPoint[][] = [];
		// A router that notes the stops and answers nothing, so the round ends there
		const router: RoadRouter = {
			route: async (stops) => {
				asked.push(stops);
				return undefined;
			},
		};
		const behavior = new TaxiBehavior(
			{ ...downtownTaxi, start: nearBorder },
			instantSimulation({
				home,
				router,
				cruise: { config: cruise, budget: { roundsLeft: 1 } },
			}),
		);

		behavior.startCruising();
		await settle();

		assert.equal(asked.length, 1);
		const [from, first, second, back] = asked[0];
		assert.deepEqual(from, nearBorder);
		assert.deepEqual(back, nearBorder);
		// Inside with a margin: an edge score of at least 0.3 (home_area.ts, TURN_SCORE)
		assert.ok(home.edgeScore(first) >= 0.3);
		assert.ok(home.edgeScore(second) >= 0.3);
		behavior.stop();
	});
});
