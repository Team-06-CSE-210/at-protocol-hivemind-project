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
import {
	NO_ROAD,
	type RoadRoute,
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

function dispatchFor(request: ReturnType<typeof rideRequest>): Dispatch {
	return {
		$type: "com.hivemind-network.coordinator.dispatch",
		taskId: "testtask",
		payload: rideTaskType.coarsen(request) as unknown as TypedObject,
		respondBy: "2026-11-05T12:00:30.000Z",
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

	test("prices an offer along the roads when the router answers in time", async () => {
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
		const answer = await taxi.onDispatch(dispatch);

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

	test("estimates in straight lines when the offer is due too soon for the router", async () => {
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

		const answer = await routed.onDispatch(soon);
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
		const courses: { points: GeoPoint[]; onRoads: boolean }[] = [];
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
				onCourse: (points, onRoads) => courses.push({ points, onRoads }),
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
		// The way ahead: both legs, then the second, then nothing
		assert.deepEqual(
			courses.map(({ points, onRoads }) => [points.length, onRoads]),
			[
				[5, true],
				[3, true],
				[0, false],
			],
		);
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
