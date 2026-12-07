import { l } from "@atproto/lex";
import * as hivemind from "../../../core/protocol/generated/com/hivemind-network.js";
import type {
	AgentBehavior,
	OfferAnswer,
	ProgressReporter,
} from "../../../core/protocol/interfaces/internal/client_lib.js";
import type {
	AgentSnapshot,
	Assignment,
	Dispatch,
	GeoPoint,
} from "../../../core/protocol/interfaces/internal/types.js";
import {
	durationOf,
	lengthOf,
	NO_ROAD,
	positionAt,
	type RoadRoute,
	type RoadRouter,
	straightLineDistance,
	straightRoute,
} from "./road_routes.js";

// How a simulated robotaxi answers dispatches and carries out rides. The agent client
// (hivemind_sdk/hivemind_agent.ts) calls it; it never talks to atproto itself.
// Numbers come from demo/autonomous_taxi/config/taxi_fleet.json.
//
// A ride follows the roads, at the times the router gives each stretch (road_routes.ts);
// without a router, or when it cannot answer, the taxi drives in straight lines at its speed.
// Offers estimate pickup, trip and price along the roads too, if the router answers well before
// the offer is due (offerReserveMs); else with straight lines times roadDistanceFactor.
//
// Payloads are checked with the ride lexicon only. The ride task type module
// (core/protocol/type_definition/task_types/taxi_ride.ts) is the coordinator's half; its extra
// rules would reject a short ride whose pickup and dropoff were rounded onto the same point
// in a dispatch.
const ride = hivemind.mobility.ride;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Configuration
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface TaxiConfig {
	id: string;
	displayName: string;
	model: string;
	plate: string;
	seats: number;
	start: GeoPoint;
	speedMetersPerSecond: number;
	maxPickupDistanceMeters: number;
	pricing: {
		currency: string;
		baseFareMinor: number;
		perKilometerMinor: number;
		perMinuteMinor: number;
	};
}

export interface TaxiFleetConfig {
	// Simulated seconds per real second: 10 means a 10-minute ride takes 1 minute in the demo
	timeScale: number;
	// Real milliseconds between two position updates while driving
	tickMs: number;
	// Street distance per straight-line distance. US road networks average about 1.2
	// (Ballou, Rahardja & Sakai 2002, Transportation Research Part A 36); city centres run higher.
	// For estimates without a router.
	roadDistanceFactor: number;
	// Real milliseconds an offer keeps in hand before the dispatch's respondBy: the router gets
	// the time before that, else the offer is estimated in straight lines. Writing the offer is
	// one record, well under a second also on a PDS, so 2000 leaves room.
	offerReserveMs: number;
	vehicles: TaxiConfig[];
}

export interface TaxiSimulationOptions {
	timeScale: number;
	tickMs: number;
	roadDistanceFactor: number;
	offerReserveMs: number;
	// Injected so tests can run a whole ride without waiting
	sleep?: (milliseconds: number) => Promise<void>;
	now?: () => Date;
	// Called on every position update, e.g. to move the taxi on the demo map
	onMove?: (position: GeoPoint) => void;
	// Where rides go; none: straight lines
	router?: RoadRouter;
	// Called at the start of each leg with the way still ahead, and with no points once the
	// ride is over, e.g. to draw the course on the demo map. legEnd: index in points where the
	// current leg ends (the pickup, or the dropoff on the last leg)
	onCourse?: (points: GeoPoint[], onRoads: boolean, legEnd: number) => void;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Taxi behavior
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export class TaxiBehavior implements AgentBehavior {
	private position: GeoPoint;
	private busy = false;
	private readonly sleep: (milliseconds: number) => Promise<void>;
	private readonly now: () => Date;

	constructor(
		private readonly taxi: TaxiConfig,
		private readonly simulation: TaxiSimulationOptions,
	) {
		this.position = { ...taxi.start };
		this.sleep =
			simulation.sleep ??
			((milliseconds) =>
				new Promise((resolve) => setTimeout(resolve, milliseconds)));
		this.now = simulation.now ?? (() => new Date());
	}

	get currentPosition(): GeoPoint {
		return { ...this.position };
	}

	// * * * * * * * * * * * * * * * * * *
	// Answering dispatches
	// * * * * * * * * * * * * * * * * * *

	// The dispatch shows a coarsened pickup (about ±400 m); good enough for an estimate
	async onDispatch(dispatch: Dispatch): Promise<OfferAnswer> {
		let snapshot = this.snapshot();

		// Only rides, and only when free
		if (!ride.request.isTypeOf(dispatch.payload)) {
			return { decision: "decline", declineReason: "other", snapshot };
		}
		if (this.busy) {
			return { decision: "decline", declineReason: "busy", snapshot };
		}

		// Can this vehicle take everyone, and is the pickup close enough?
		const request = ride.request.parse(dispatch.payload);
		if (request.passengers > this.taxi.seats) {
			return {
				decision: "decline",
				declineReason: "insufficientCapacity",
				snapshot,
			};
		}
		// A cheap look first, so a taxi far away asks the router nothing
		if (
			this.roadDistance(this.position, request.pickup) >
			this.taxi.maxPickupDistanceMeters
		) {
			return { decision: "decline", declineReason: "outOfArea", snapshot };
		}

		// Estimate the ride in simulated seconds: along the roads where the router answers before
		// the offer is due, else straight lines times roadDistanceFactor at the taxi's speed
		const deadline = new Date(
			Date.parse(dispatch.respondBy) - this.simulation.offerReserveMs,
		);
		const origin = this.currentPosition;
		const legs = await this.askRouter(
			[origin, request.pickup, request.dropoff],
			deadline,
		);
		// The router took time: the answer reports the taxi as it is now, and the taxi may have
		// taken a ride meanwhile
		snapshot = this.snapshot();
		if (this.busy) {
			return { decision: "decline", declineReason: "busy", snapshot };
		}
		// The service found no road from the taxi to the pickup, or on to the dropoff
		if (legs === NO_ROAD) {
			return { decision: "decline", declineReason: "outOfArea", snapshot };
		}
		const estimate =
			legs === undefined
				? this.straightEstimate(origin, request.pickup, request.dropoff)
				: {
						pickupDistanceMeters: lengthOf(legs[0]),
						pickupSeconds: durationOf(legs[0]),
						tripDistanceMeters: lengthOf(legs[1]),
						tripSeconds: durationOf(legs[1]),
					};
		if (estimate.pickupDistanceMeters > this.taxi.maxPickupDistanceMeters) {
			return { decision: "decline", declineReason: "outOfArea", snapshot };
		}

		// Price it
		const { tripDistanceMeters } = estimate;
		const pickupEtaSeconds = Math.round(estimate.pickupSeconds);
		const tripDurationSeconds = Math.round(estimate.tripSeconds);
		const { pricing } = this.taxi;
		const priceMinor = Math.round(
			pricing.baseFareMinor +
				(pricing.perKilometerMinor * tripDistanceMeters) / 1000 +
				(pricing.perMinuteMinor * tripDurationSeconds) / 60,
		);

		// build() adds the $type; asUnknown$TypedObject lets it into the open payload union
		const offer = ride.offer.build({
			pickupEtaSeconds,
			tripDurationSeconds,
			tripDistanceMeters: Math.round(tripDistanceMeters),
			price: { amountMinor: priceMinor, currency: pricing.currency },
			vehicle: {
				model: this.taxi.model,
				plate: this.taxi.plate,
				seats: this.taxi.seats,
			},
		});
		return {
			decision: "accept",
			payload: l.asUnknown$TypedObject(offer),
			snapshot,
		};
	}

	// * * * * * * * * * * * * * * * * * *
	// Carrying out an assignment
	// * * * * * * * * * * * * * * * * * *

	// The agent client has verified the attestation before this is called.
	// The assignment carries the exact pickup and dropoff.
	async onAssignment(
		assignment: Assignment,
		report: ProgressReporter,
	): Promise<void> {
		this.busy = true;
		try {
			const request = ride.request.parse(assignment.request);
			await report({ status: "accepted", position: this.currentPosition });

			// The course: to the pickup, then to the dropoff
			const [toPickup, toDropoff] = await this.plan([
				this.currentPosition,
				request.pickup,
				request.dropoff,
			]);

			// Drive to the pickup
			this.showCourse([toPickup, toDropoff]);
			await report({
				status: "enRoute",
				position: this.currentPosition,
				eta: this.etaAfter(toPickup),
			});
			await this.drive(toPickup);
			await report({ status: "arrived", position: this.currentPosition });

			// Drive the passengers to the dropoff
			this.showCourse([toDropoff]);
			await report({
				status: "inProgress",
				position: this.currentPosition,
				eta: this.etaAfter(toDropoff),
			});
			await this.drive(toDropoff);
			await report({ status: "completed", position: this.currentPosition });
		} catch (error) {
			await report({
				status: "failed",
				position: this.currentPosition,
				note: String(error).slice(0, 300),
			});
		} finally {
			this.showCourse([]);
			this.busy = false;
		}
	}

	// Nothing to undo: the taxi only reserves itself once assigned
	onLost(): void {}

	// * * * * * * * * * * * * * * * * * *
	// Simulation
	// * * * * * * * * * * * * * * * * * *

	// The legs between the stops: along the roads if the router answers, else straight lines
	// at the taxi's speed. A router that fails never fails the ride.
	private async plan(stops: GeoPoint[]): Promise<RoadRoute[]> {
		const legs = await this.askRouter(stops);
		return Array.isArray(legs)
			? legs
			: stops
					.slice(1)
					.map((stop, index) =>
						straightRoute(stops[index], stop, this.taxi.speedMetersPerSecond),
					);
	}

	// The legs between the stops from the router, if it answers with them, and before the
	// deadline (real time) if there is one; NO_ROAD when it answers that no road joins the stops;
	// undefined without a router, after the deadline, or when it fails. At the deadline the
	// request is called off, so it no longer holds up the requests after it on a shared router.
	// The one place that checks the router's answer, whichever router it is.
	private async askRouter(
		stops: GeoPoint[],
		deadline?: Date,
	): Promise<RoadRoute[] | typeof NO_ROAD | undefined> {
		const { router } = this.simulation;
		const waitMs =
			deadline === undefined
				? undefined
				: deadline.getTime() - this.now().getTime();
		if (router === undefined || (waitMs !== undefined && waitMs <= 0)) {
			return undefined;
		}
		const callOff = new AbortController();
		const answer = router.route(stops, callOff.signal).catch(() => undefined);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late =
			waitMs === undefined
				? undefined
				: new Promise<undefined>((resolve) => {
						timer = setTimeout(() => resolve(undefined), waitMs);
					});
		try {
			const legs = await (late === undefined
				? answer
				: Promise.race([answer, late]));
			if (legs === NO_ROAD) {
				return NO_ROAD;
			}
			return Array.isArray(legs) && legs.length === stops.length - 1
				? legs
				: undefined;
		} finally {
			clearTimeout(timer);
			callOff.abort();
		}
	}

	// The ride estimated without a router: straight lines times roadDistanceFactor, at the
	// taxi's speed
	private straightEstimate(
		origin: GeoPoint,
		pickup: GeoPoint,
		dropoff: GeoPoint,
	) {
		const pickupDistanceMeters = this.roadDistance(origin, pickup);
		const tripDistanceMeters = this.roadDistance(pickup, dropoff);
		return {
			pickupDistanceMeters,
			pickupSeconds: pickupDistanceMeters / this.taxi.speedMetersPerSecond,
			tripDistanceMeters,
			tripSeconds: tripDistanceMeters / this.taxi.speedMetersPerSecond,
		};
	}

	// Drive one leg in ticks; each tick covers tickMs × timeScale simulated milliseconds, so
	// every stretch takes the time its leg gives it. Ends exactly at the leg's end.
	private async drive(leg: RoadRoute): Promise<void> {
		const secondsPerTick =
			(this.simulation.tickMs * this.simulation.timeScale) / 1000;
		const totalSeconds = durationOf(leg);
		for (
			let elapsed = secondsPerTick;
			elapsed < totalSeconds;
			elapsed += secondsPerTick
		) {
			this.position = positionAt(leg, elapsed);
			this.simulation.onMove?.(this.currentPosition);
			await this.sleep(this.simulation.tickMs);
		}
		this.position = { ...leg.points[leg.points.length - 1] };
		this.simulation.onMove?.(this.currentPosition);
	}

	// Tell the map the way still ahead: the legs' points in a row, and where the current leg ends
	// among them; none once the ride is over
	private showCourse(legs: RoadRoute[]): void {
		const points = legs.flatMap((leg, index) =>
			index === 0 ? leg.points : leg.points.slice(1),
		);
		this.simulation.onCourse?.(
			points,
			legs.length > 0 && legs.every((leg) => leg.onRoads),
			legs.length > 0 ? legs[0].points.length - 1 : 0,
		);
	}

	// Wall-clock time of arrival in the demo after the leg, i.e. its simulated time divided by
	// timeScale
	private etaAfter(leg: RoadRoute): l.DatetimeString {
		const realMilliseconds =
			(durationOf(leg) * 1000) / this.simulation.timeScale;
		return l.toDatetimeString(
			new Date(this.now().getTime() + realMilliseconds),
		);
	}

	// Street distance as estimated from the straight line
	private roadDistance(from: GeoPoint, to: GeoPoint): number {
		return straightLineDistance(from, to) * this.simulation.roadDistanceFactor;
	}

	private snapshot(): AgentSnapshot {
		return {
			position: this.currentPosition,
			batteryPercent: 100,
			operationalStatus: this.busy ? "busy" : "available",
		};
	}
}
