import { l } from "@atproto/lex";
import * as hivemind from "../../../core/protocol/generated/com/hivemind-network.js";
import type {
	AgentBehavior,
	AgentStatusDraft,
	OfferAnswer,
	ProgressReporter,
} from "../../../core/protocol/interfaces/internal/client_lib.js";
import type {
	AgentSnapshot,
	Assignment,
	Dispatch,
	GeoPoint,
} from "../../../core/protocol/interfaces/internal/types.js";
import { type HomeArea, pointAt } from "./home_area.js";
import {
	durationOf,
	estimateLegs,
	joinRoads,
	NO_ROAD,
	positionAt,
	type RoadRoute,
	type RoadRouter,
	straightLineDistance,
	straightRoute,
} from "./road_routes.js";
import { scaledIntervalMs } from "./time_scale.js";

// How a simulated robotaxi answers dispatches and carries out rides. The agent client
// (hivemind_sdk/hivemind_agent.ts) calls it; it never talks to atproto itself.
// Numbers come from demo/autonomous_taxi/config/taxi_fleet.json.
//
// A ride follows the roads, at the times the router gives each stretch (road_routes.ts);
// without a router, or when it cannot answer, the taxi drives in straight lines at its speed.
// Offers come in two steps (ADR-013): a quick estimate in straight lines times roadDistanceFactor,
// asking the router nothing; then, when the coordinator asks the taxis of the best few, a precise
// one along the roads, if the router answers well before it is due (offerReserveMs). With a
// route service of one's own (RoadRouter.unmetered, ADR-023) every offer is precise at once: the
// roads cost nothing to ask, so there is nothing to ration.
//
// Payloads are checked with the ride lexicon only. The ride task type module
// (core/protocol/type_definition/task_types/taxi_ride.ts) is the coordinator's half; its extra
// rules would reject a short ride whose pickup and dropoff were rounded onto the same point
// in a dispatch.
// Used by: demo_network.ts, demo_commands.ts (setTimeScale), run_demo.ts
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
	// The zone (a feed's rkey in scenario.json) the taxi cruises in while free; none: all of its
	// operator's zones. Copies of the demo at scale have one (spawn_zones.json, scaled_fleet.ts)
	homeZone?: string;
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
	// Real milliseconds between two status reports of a taxi at timeScale (agent.status, ADR-017),
	// the same simulated time at any other speed (time_scale.ts); none: the SDK's 30 s
	statusIntervalMs?: number;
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
	// Simulated seconds the taxi stands at the pickup while the riders get in, and at the dropoff
	// while they get out
	boardingSeconds: number;
	alightingSeconds: number;
	// How free taxis drive around while they wait for a ride; none: they stand still
	cruise?: CruiseConfig;
	// The fares of the taxis of each zone (a feed's rkey), so a ride's length decides which is
	// cheapest: downtown a low flat fare and a high rate per km, the county the other way round,
	// central San Diego between them (_autonomous_taxi.md, Fares).
	// The added taxis of the demo at scale take their zone's (scaled_fleet.ts); the configured
	// vehicles carry the same in their own pricing
	pricingByZone?: Readonly<Record<string, TaxiConfig["pricing"]>>;
	vehicles: TaxiConfig[];
}

// A free taxi's round: from where it stands along the roads through two turning points and
// back, driven to and fro until its next ride. One route request per round, so the route service
// is asked once per taxi at the start and once after each ride, never while a round lasts. With
// a home area, the turning points keep the taxi in its zones, and a taxi whose ride ended
// outside drives back in first (home_area.ts)
export interface CruiseConfig {
	// Meters from the taxi to each turning point, as the crow flies
	radiusMeters: number;
	// Real milliseconds between two position updates on the round
	tickMs: number;
	// Share of the roads' own speed the taxi cruises at
	speedFactor: number;
	// Rounds all taxis together may ask a metered route service for in one run; after that a taxi
	// stands where its ride ended. A service of one's own has no such limit (ADR-023)
	maxRounds: number;
	// Real milliseconds between two looks at whether a cruising taxi is still in its zones, at the
	// fleet's time scale (longer in proportion at a faster one, time_scale.ts); one that left them
	// drives back in. None: only at the start of each round
	homeCheckMs?: number;
}

export interface TaxiSimulationOptions {
	timeScale: number;
	tickMs: number;
	roadDistanceFactor: number;
	offerReserveMs: number;
	// Simulated seconds at the pickup and at the dropoff; none: the taxi drives on at once
	boardingSeconds?: number;
	alightingSeconds?: number;
	// Rounds while free (startCruising), with the count of rounds still allowed, which all
	// taxis share; needs a router
	cruise?: { config: CruiseConfig; budget: { roundsLeft: number } };
	// The zones the taxi serves, which it stays in while it cruises; none: it cruises anywhere
	home?: HomeArea;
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

// The ride the taxi is on was ended from outside (endRide): it stops where it is
class RideOverError extends Error {}

export class TaxiBehavior implements AgentBehavior {
	private position: GeoPoint;
	private busy = false;
	// The task of the ride the taxi is carrying out, and whether that ride was ended meanwhile
	private riding?: string;
	private rideOver = false;
	// simulation.timeScale at the start; setTimeScale changes it
	private timeScale: number;
	// Whether the taxi cruises while free, and the number of its current round: a round ends
	// when another begins, a ride starts or the taxi stops
	private cruises = false;
	// Whether the taxi parks while free (park): back into its zones, then standing
	private parks = false;
	private round = 0;
	// The roads the taxi last drove, joined: its ride's last leg or its round. Once the rounds'
	// budget is spent, a free taxi drives them to and fro again, without asking the route service
	private lastRoads?: RoadRoute;
	// Where on those roads it was when it last drove them to and fro, and which way it went: a
	// taxi that parked there and cruises again goes on from there, as long as it has not moved
	private cruiseCursor?: {
		way: RoadRoute;
		at: number;
		forward: boolean;
		position: GeoPoint;
	};
	private stopped = false;
	private readonly sleep: (milliseconds: number) => Promise<void>;
	private readonly now: () => Date;

	constructor(
		private readonly taxi: TaxiConfig,
		private readonly simulation: TaxiSimulationOptions,
	) {
		this.position = { ...taxi.start };
		this.timeScale = simulation.timeScale;
		this.sleep =
			simulation.sleep ??
			((milliseconds) =>
				new Promise((resolve) => setTimeout(resolve, milliseconds)));
		this.now = simulation.now ?? (() => new Date());
	}

	get currentPosition(): GeoPoint {
		return { ...this.position };
	}

	// The simulation's speed now (setTimeScale)
	get currentTimeScale(): number {
		return this.timeScale;
	}

	// What the coordinator's pre-filter reads (agent.status, ADR-017): free or on a ride, where the
	// taxi is (the SDK rounds it to about 500 m) and its seats
	status(): AgentStatusDraft {
		return {
			operationalStatus: this.busy ? "busy" : "available",
			position: this.currentPosition,
			capacity: l.asUnknown$TypedObject(
				ride.capacity.build({ seats: this.taxi.seats }),
			),
		};
	}

	// Run the simulation at another speed from the next tick on, also in the middle of a leg.
	// ETAs already reported keep the speed they were reported at.
	setTimeScale(timeScale: number): void {
		this.timeScale = timeScale;
	}

	// Drive rounds whenever free, from now on (simulation.cruise); without it, or without a
	// router, the taxi stands still as before
	startCruising(): void {
		this.cruises = true;
		this.parks = false;
		this.cruise();
	}

	// Park whenever free, from now on: the round under way ends, a taxi outside its zones drives
	// back in (now, or once its ride is over), then it stands until a ride comes. startCruising()
	// lets it drive rounds again
	park(): void {
		this.cruises = false;
		this.parks = true;
		this.round++;
		this.parkInside();
	}

	// Stop for good: no more rounds, e.g. when the demo ends
	stop(): void {
		this.stopped = true;
	}

	// The task ended before the taxi finished its ride (the rider cancelled): stop driving at the
	// next tick and be free again. The agent client tells a behavior nothing of a task's end; the
	// taxi would learn it only from its next report being refused, at the next stop. So whoever
	// runs the taxi tells it (run_demo.ts, from the coordinator's protocol log)
	endRide(taskId: string): void {
		if (this.riding === taskId) {
			this.rideOver = true;
		}
	}

	// * * * * * * * * * * * * * * * * * *
	// Answering dispatches
	// * * * * * * * * * * * * * * * * * *

	// The first answer (two-step offers, ADR-013): a quick estimate in straight lines times
	// roadDistanceFactor, asking the router nothing. The coordinator asks the taxis of the best few
	// estimates for a precise offer (onRefine). Without a router, straight lines are all the taxi
	// can do, so its estimate is its precise offer. With an unmetered router (ADR-023) the taxi
	// asks it now and answers precisely at once, so the coordinator ranks roads, not straight
	// lines, and has no one to ask again; if the router does not answer in time, the quick
	// estimate goes out as before. The dispatch shows a coarsened pickup (about ±400 m); good
	// enough for an estimate
	async onDispatch(dispatch: Dispatch): Promise<OfferAnswer> {
		const checked = this.check(dispatch);
		if ("decision" in checked) {
			return checked;
		}
		const { request } = checked;
		const { router } = this.simulation;
		if (router?.unmetered === true) {
			return this.preciseOffer(request, dispatch.respondBy, "quick");
		}
		const estimate = this.straightEstimate(
			this.currentPosition,
			request.pickup,
			request.dropoff,
		);
		return this.offerFor(
			estimate,
			checked.snapshot,
			router === undefined ? "precise" : "quick",
		);
	}

	// The precise offer the coordinator asked for: along the roads where the router answers before
	// the refinement's respondBy, less offerReserveMs; else the straight estimate again
	async onRefine(dispatch: Dispatch): Promise<OfferAnswer> {
		const checked = this.check(dispatch);
		if ("decision" in checked) {
			return checked;
		}
		return this.preciseOffer(
			checked.request,
			dispatch.refine?.respondBy ?? dispatch.respondBy,
			"precise",
		);
	}

	// An offer along the roads: the router's meters and seconds from the taxi to the pickup and on
	// to the dropoff, asked for until respondBy less offerReserveMs. Without an answer by then,
	// the straight estimate, as an offer of the precision given
	private async preciseOffer(
		request: hivemind.mobility.ride.Request,
		respondBy: string,
		withoutAnswer: "quick" | "precise",
	): Promise<OfferAnswer> {
		const deadline = new Date(
			Date.parse(respondBy) - this.simulation.offerReserveMs,
		);
		const origin = this.currentPosition;
		const legs = await this.askRouter(
			(router, signal) =>
				estimateLegs(router, [origin, request.pickup, request.dropoff], signal),
			2,
			deadline,
		);
		// The router took time: the answer reports the taxi as it is now, and the taxi may have
		// taken a ride meanwhile
		const snapshot = this.snapshot();
		if (this.busy) {
			return { decision: "decline", declineReason: "busy", snapshot };
		}
		// The service found no road from the taxi to the pickup, or on to the dropoff
		if (legs === NO_ROAD) {
			return { decision: "decline", declineReason: "outOfArea", snapshot };
		}
		if (legs === undefined) {
			return this.offerFor(
				this.straightEstimate(origin, request.pickup, request.dropoff),
				snapshot,
				withoutAnswer,
			);
		}
		return this.offerFor(
			{
				pickupDistanceMeters: legs[0].meters,
				pickupSeconds: legs[0].seconds,
				tripDistanceMeters: legs[1].meters,
				tripSeconds: legs[1].seconds,
			},
			snapshot,
			"precise",
		);
	}

	// What both answers check first: only rides, only when free, enough seats, and the pickup in
	// reach by a cheap look, so a taxi far away asks the router nothing. A decline, or the request
	private check(
		dispatch: Dispatch,
	):
		| OfferAnswer
		| { request: hivemind.mobility.ride.Request; snapshot: AgentSnapshot } {
		const snapshot = this.snapshot();
		if (!ride.request.isTypeOf(dispatch.payload)) {
			return { decision: "decline", declineReason: "other", snapshot };
		}
		if (this.busy) {
			return { decision: "decline", declineReason: "busy", snapshot };
		}
		const request = ride.request.parse(dispatch.payload);
		if (request.passengers > this.taxi.seats) {
			return {
				decision: "decline",
				declineReason: "insufficientCapacity",
				snapshot,
			};
		}
		if (
			this.roadDistance(this.position, request.pickup) >
			this.taxi.maxPickupDistanceMeters
		) {
			return { decision: "decline", declineReason: "outOfArea", snapshot };
		}
		return { request, snapshot };
	}

	// The offer for an estimate in simulated seconds and meters: priced from its trip, declined
	// when the way to the pickup is beyond the taxi's range
	private offerFor(
		estimate: {
			pickupDistanceMeters: number;
			pickupSeconds: number;
			tripDistanceMeters: number;
			tripSeconds: number;
		},
		snapshot: AgentSnapshot,
		precision: "quick" | "precise",
	): OfferAnswer {
		if (estimate.pickupDistanceMeters > this.taxi.maxPickupDistanceMeters) {
			return { decision: "decline", declineReason: "outOfArea", snapshot };
		}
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
			// A precise offer needs no word: it is the default
			...(precision === "quick" ? { precision } : {}),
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
		this.riding = assignment.taskId;
		this.rideOver = false;
		// The ride takes over from the round, from where the taxi is now
		this.round++;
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
			await this.stand(this.simulation.boardingSeconds ?? 0);

			// Drive the passengers to the dropoff
			this.showCourse([toDropoff]);
			await report({
				status: "inProgress",
				position: this.currentPosition,
				eta: this.etaAfter(toDropoff),
			});
			await this.drive(toDropoff);
			this.lastRoads = joinRoads([toDropoff]) ?? this.lastRoads;
			await this.stand(this.simulation.alightingSeconds ?? 0);
			await report({ status: "completed", position: this.currentPosition });
		} catch (error) {
			// A ride that was ended has nothing to report: its task is over and takes no report.
			// That shows as a tick refused (RideOverError), or as a report the ended task refused
			if (!this.rideOver) {
				await report({
					status: "failed",
					position: this.currentPosition,
					note: String(error).slice(0, 300),
				});
			}
		} finally {
			this.showCourse([]);
			this.riding = undefined;
			this.busy = false;
			if (this.parks) {
				this.parkInside();
			} else {
				this.cruise();
			}
		}
	}

	// Nothing to undo: the taxi only reserves itself once assigned
	onLost(): void {}

	// * * * * * * * * * * * * * * * * * *
	// Simulation
	// * * * * * * * * * * * * * * * * * *

	// One round while free: ask the router for a way through two turning points and back, then
	// drive it to and fro. Ends when a ride starts, another round begins or the taxi stops; a
	// round the router cannot give leaves the taxi standing. A taxi outside its home area drives
	// back in first. Once the rounds' budget is spent, the taxi drives the roads it last drove to
	// and fro instead, if they lie in its zones: no route request, and it keeps moving
	private cruise(): void {
		const { cruise, home } = this.simulation;
		if (!this.cruises || cruise === undefined || this.busy || this.stopped) {
			return;
		}
		const round = ++this.round;
		const live = () => round === this.round && !this.busy && !this.stopped;
		const drive = async () => {
			const { radiusMeters, tickMs } = cruise.config;
			// 1. Outside its zones (a ride ended there): back in first, at the roads' own speed.
			//    Not a round, so not counted against the rounds' budget: a taxi never stays out
			if (home !== undefined && !home.contains(this.position)) {
				if (!(await this.driveBack(home, tickMs, live))) {
					return;
				}
			}

			// 2. A round through two turning points and back; without budget, the roads it last
			//    drove: from where it stopped on them if it still stands there (it parked), else
			//    from their end, where a ride or a round left it
			if (cruise.budget.roundsLeft <= 0) {
				const roads = this.lastRoads;
				if (
					roads !== undefined &&
					(home === undefined || inside(home, roads))
				) {
					const cursor = this.cruiseCursor;
					const resume =
						cursor !== undefined &&
						cursor.way === roads &&
						cursor.position === this.position;
					await this.toAndFro(
						roads,
						resume ? cursor.at : durationOf(roads),
						resume ? cursor.forward : false,
						live,
					);
				}
				return;
			}
			cruise.budget.roundsLeft--;
			const bearing = Math.random() * 2 * Math.PI;
			const [first, second] = home?.turningPoints(
				this.position,
				radiusMeters,
			) ?? [
				pointAt(this.position, radiusMeters, bearing),
				pointAt(this.position, radiusMeters, bearing + (2 * Math.PI) / 3),
			];
			const from = this.position;
			const legs = await this.askRouter(
				(router, signal) => router.route([from, first, second, from], signal),
				3,
			);
			const way = Array.isArray(legs) ? joinRoads(legs) : undefined;
			if (way === undefined) {
				return;
			}
			this.lastRoads = way;
			await this.toAndFro(way, 0, true, live);
		};
		// The router never rejects; a round that fails otherwise only leaves the taxi standing
		drive().catch(() => {});
	}

	// A parked taxi outside its zones drives back in, at the roads' own speed; inside, or without
	// zones, it stays where it is
	private parkInside(): void {
		const { home } = this.simulation;
		if (
			!this.parks ||
			home === undefined ||
			this.busy ||
			this.stopped ||
			home.contains(this.position)
		) {
			return;
		}
		const round = ++this.round;
		const live = () => round === this.round && !this.busy && !this.stopped;
		const tickMs =
			this.simulation.cruise?.config.tickMs ?? this.simulation.tickMs;
		// The router never rejects; a way back that fails otherwise only leaves the taxi standing
		this.driveBack(home, tickMs, live).catch(() => {});
	}

	// Drive a way to and fro at the cruise's speed, from `at` seconds along it, until a ride or
	// another round takes over (live). Every homeCheckMs a taxi that the roads took out of its
	// zones starts a new round, which drives it back in first
	private async toAndFro(
		way: RoadRoute,
		start: number,
		startForward: boolean,
		live: () => boolean,
	): Promise<void> {
		const { cruise, home } = this.simulation;
		if (cruise === undefined) {
			return;
		}
		const { tickMs, speedFactor } = cruise.config;
		const total = durationOf(way);
		let at = start;
		let forward = startForward;
		// Real milliseconds since the taxi last looked whether it is still in its zones
		let sinceHomeCheck = 0;
		while (live()) {
			await this.sleep(tickMs);
			if (!live()) {
				return;
			}
			const step = ((tickMs * this.timeScale) / 1000) * speedFactor;
			at += forward ? step : -step;
			if (at >= total || at <= 0) {
				at = Math.min(total, Math.max(0, at));
				forward = !forward;
			}
			this.position = positionAt(way, at);
			this.cruiseCursor = { way, at, forward, position: this.position };
			this.simulation.onMove?.(this.currentPosition);
			// The roads of a round can bend out of the zones: every homeCheckMs, a taxi that left
			// them starts a new round, which drives it back in first
			sinceHomeCheck += tickMs;
			const { homeCheckMs } = cruise.config;
			if (
				home !== undefined &&
				homeCheckMs !== undefined &&
				sinceHomeCheck >=
					scaledIntervalMs(
						homeCheckMs,
						this.timeScale,
						this.simulation.timeScale,
					)
			) {
				sinceHomeCheck = 0;
				if (!home.contains(this.position)) {
					this.cruise();
					return;
				}
			}
		}
	}

	// Drive from outside the home area to a point well inside it (HomeArea.wayBack): along the
	// roads if the router answers, else straight at the taxi's speed. False if a ride or another
	// round took over on the way (live)
	private async driveBack(
		home: HomeArea,
		tickMs: number,
		live: () => boolean,
	): Promise<boolean> {
		const target = home.wayBack(this.position);
		const [way] = await this.plan([this.position, target]);
		const total = durationOf(way);
		let at = 0;
		while (at < total) {
			await this.sleep(tickMs);
			if (!live()) {
				return false;
			}
			at = Math.min(total, at + (tickMs * this.timeScale) / 1000);
			this.position = positionAt(way, at);
			this.simulation.onMove?.(this.currentPosition);
		}
		return live();
	}

	// The legs between the stops: along the roads if the router answers, else straight lines
	// at the taxi's speed. A router that fails never fails the ride.
	private async plan(stops: GeoPoint[]): Promise<RoadRoute[]> {
		const legs = await this.askRouter(
			(router, signal) => router.route(stops, signal),
			stops.length - 1,
		);
		return Array.isArray(legs)
			? legs
			: stops
					.slice(1)
					.map((stop, index) =>
						straightRoute(stops[index], stop, this.taxi.speedMetersPerSecond),
					);
	}

	// What the router answers to `ask` (its routes, or its estimates), if it answers with as many
	// legs as asked for, and before the deadline (real time) if there is one; NO_ROAD when it
	// answers that no road joins the stops; undefined without a router, after the deadline, or
	// when it fails. At the deadline the request is called off, so it no longer holds up the
	// requests after it on a shared router. The one place that checks the router's answer,
	// whichever router it is.
	private async askRouter<Leg>(
		ask: (
			router: RoadRouter,
			signal: AbortSignal,
		) => Promise<Leg[] | typeof NO_ROAD | undefined>,
		legCount: number,
		deadline?: Date,
	): Promise<Leg[] | typeof NO_ROAD | undefined> {
		const { router } = this.simulation;
		const waitMs =
			deadline === undefined
				? undefined
				: deadline.getTime() - this.now().getTime();
		if (router === undefined || (waitMs !== undefined && waitMs <= 0)) {
			return undefined;
		}
		const callOff = new AbortController();
		const answer = ask(router, callOff.signal).catch(() => undefined);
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
			return Array.isArray(legs) && legs.length === legCount ? legs : undefined;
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

	// Drive one leg in ticks, so every stretch takes the time its leg gives it and the leg the
	// time the taxi said it would (etaAfter). Ends exactly at the leg's end. A new time scale
	// takes effect at the next tick.
	private async drive(leg: RoadRoute): Promise<void> {
		const totalSeconds = durationOf(leg);
		for (
			let elapsed = await this.tick();
			elapsed < totalSeconds;
			elapsed += await this.tick()
		) {
			this.position = positionAt(leg, elapsed);
			this.simulation.onMove?.(this.currentPosition);
		}
		this.position = { ...leg.points[leg.points.length - 1] };
		this.simulation.onMove?.(this.currentPosition);
	}

	// Stand still for the given simulated seconds, in ticks, so a new time scale takes effect
	// here too
	private async stand(seconds: number): Promise<void> {
		let elapsed = 0;
		while (elapsed < seconds) {
			elapsed += await this.tick();
		}
	}

	// One tick of a ride: wait tickMs, then tell the simulated seconds that passed at the current
	// time scale. By the clock, since a timer fires late, a little every time, and counted as
	// tickMs each a ride of many ticks would take noticeably longer than its legs say; at least
	// tickMs, for a clock that stands still (tests). Rejects once the ride was ended (endRide)
	private async tick(): Promise<number> {
		const before = this.now().getTime();
		await this.sleep(this.simulation.tickMs);
		if (this.rideOver) {
			throw new RideOverError("the ride was ended");
		}
		const waitedMs = Math.max(
			this.simulation.tickMs,
			this.now().getTime() - before,
		);
		return (waitedMs * this.timeScale) / 1000;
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
		const realMilliseconds = (durationOf(leg) * 1000) / this.timeScale;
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

// Whether a way lies in the home area: its ends and three points between them
function inside(home: HomeArea, way: RoadRoute): boolean {
	const total = durationOf(way);
	return [0, 0.25, 0.5, 0.75, 1].every((share) =>
		home.contains(positionAt(way, total * share)),
	);
}
