import { l } from "@atproto/lex";
import * as hivemind from "../../core/protocol/generated/com/hivemind-network.js";
import type { TaskHandle } from "../../core/protocol/interfaces/internal/client_lib.js";
import { isEndPhase } from "../../core/protocol/interfaces/internal/task_phases.js";
import type { TaskState } from "../../core/protocol/interfaces/internal/types.js";
import type { HivemindRequester } from "../../hivemind_sdk/hivemind_requester.js";
import type { DemoConfig } from "./config/demo_config.js";
import type {
	GeoPoint,
	Ride,
	RideOption,
	RiderPlaces,
	RiderWaiting,
	RideTerms,
	TaskPhase,
} from "./demo_events.js";
import {
	durationOf,
	lengthOf,
	NO_ROAD,
	type RoadRoute,
	type RoadRouter,
	roadsideStops,
	stopsFarFromRoad,
	straightLineDistance,
} from "./simulation/road_routes.js";

// The rider's app: requests a ride and follows it through the requester's task handle, as a real
// app would. One ride at a time. Like a rider's app, it first checks that the pickup and the
// dropoff lie near a road, and moves a place inside a block to the roadside. When no taxi took a
// request, the rider may wait: the app then requests the same ride again until a taxi takes it.
// The places stay fixed from the request until the ride ends or the rider stops waiting. The
// demo page drives it with commands (demo_commands.ts); headless, run_demo.ts requests the
// scenario's ride.
// Used by: run_demo.ts, demo_commands.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const RIDE_REQUEST_TYPE = "com.hivemind-network.mobility.ride#request";

// What the rider's app says when a stop has no road near it, by stop: pickup, dropoff
const NO_ROAD_NEAR = [
	"No available road found near pickup location",
	"No available road found near drop-off location",
];
// ... and when both lie near roads that do not connect (one on an island, say)
const NO_ROAD_BETWEEN = "No road connects the pickup and drop-off locations";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// App
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface RideRequest extends RiderPlaces {
	passengers: number;
	selectionMode: "auto" | "choose";
	// Choose mode: take the best option after config.selectionDelayMs, as the headless demo does;
	// else the rider selects (select())
	autoSelect: boolean;
}

// The roadside points for a pickup and a dropoff, each only where the place lies off the road
export interface Roadside {
	pickup?: GeoPoint;
	dropoff?: GeoPoint;
}

// The drive from the pickup to the dropoff along the roads, and, where the check was made
// with a taxi's place, how long that taxi needs to the pickup
export interface TripEstimate {
	durationSeconds: number;
	distanceMeters: number;
	waitSeconds?: number;
}

// What the road check found: why the ride is not requested, or where the stops meet the road
// and how long the drive between them is; none of them when the route service did not answer
interface RoadCheck {
	refusal?: string;
	roadside?: Roadside;
	trip?: TripEstimate;
}

export interface RiderAppHooks {
	// Every change of the ride, whole
	onRide(ride: Ride): void;
	// The app did not request the ride, and why
	onRefused(reason: string): void;
	// The app is about to write a request, past the road check
	onRequesting(): void;
	// The rider waits for a free taxi (waitForTaxi), or no longer (undefined)
	onWaiting?(waiting: RiderWaiting | undefined): void;
	// A request made while waiting, with the promise of its ride's end, as request() returns it
	onRetry?(ended: Promise<Ride>): void;
	// A request made while waiting failed; the rider no longer waits
	onError?(error: unknown): void;
}

export class RiderApp {
	private current?: { task: TaskHandle; ride: Ride };
	// A request on its way: checking the roads or writing the request
	private requesting = false;
	// The ride the rider asked for last, which waiting requests again
	private lastRequest?: RideRequest;
	// While the rider waits for a free taxi: since when, the requests made, and the timer of
	// the next one
	private waiting?: {
		since: string;
		tries: number;
		timer?: ReturnType<typeof setTimeout>;
	};
	// The latest road check the route service answered, kept while the places stay the same:
	// the page asks where the roadside is when a place moves, and the request that follows
	// would ask the service the same again
	private checked?: {
		stops: [GeoPoint, GeoPoint];
		from?: GeoPoint;
		roads: RoadCheck;
	};

	constructor(
		// The rider's own requester client, registered with the coordinator
		private readonly client: HivemindRequester,
		private readonly config: DemoConfig,
		private readonly router: RoadRouter | undefined,
		private readonly hooks: RiderAppHooks,
		// A wait of the config at the simulation's speed now (simulation/time_scale.ts); none: as
		// configured
		private readonly scaled: (intervalMs: number) => number = (intervalMs) =>
			intervalMs,
	) {}

	// Whether the rider's places are fixed: while a request is checked or written, while its ride
	// is under way, and while the rider waits for a free taxi
	get placesLocked(): boolean {
		return (
			this.current !== undefined ||
			this.requesting ||
			this.waiting !== undefined
		);
	}

	// Request a ride; resolves once the request is written, with a promise of the ride's end.
	// Undefined when the app does not request it (no road near a stop).
	async request(
		request: RideRequest,
	): Promise<{ ended: Promise<Ride> } | undefined> {
		if (this.current !== undefined || this.requesting) {
			throw new Error(
				"A ride is under way: cancel it or wait for it to end first",
			);
		}
		this.requesting = true;
		try {
			return await this.write(request);
		} finally {
			this.requesting = false;
		}
	}

	private async write(
		request: RideRequest,
	): Promise<{ ended: Promise<Ride> } | undefined> {
		const { passengers, selectionMode } = request;
		const roads = await this.check(request.pickup, request.dropoff);
		if (roads.refusal !== undefined) {
			this.hooks.onRefused(roads.refusal);
			return undefined;
		}
		// The ride goes from roadside to roadside where the rider's places lie off the road
		const pickup = roads.roadside?.pickup ?? request.pickup;
		const dropoff = roads.roadside?.dropoff ?? request.dropoff;
		// Checked with the ride lexicon here; the SDK checks it again with the task type's module
		const payload = hivemind.mobility.ride.request.parse({
			$type: RIDE_REQUEST_TYPE,
			pickup,
			dropoff,
			passengers,
		});
		this.hooks.onRequesting();
		this.lastRequest = request;
		// A request made while the rider waits for a taxi keeps searching as widely as the last
		// search got (ADR-017)
		const task = await this.client.request(
			l.asUnknown$TypedObject({ ...payload, $type: RIDE_REQUEST_TYPE }),
			{
				selectionMode,
				...(this.waiting === undefined ? {} : { widestSearch: true }),
			},
		);
		const ride: Ride = {
			taskId: task.taskId,
			selectionMode,
			pickup,
			dropoff,
			...(pickup === request.pickup ? {} : { riderPickup: request.pickup }),
			...(dropoff === request.dropoff ? {} : { riderDropoff: request.dropoff }),
			passengers,
			options: [],
		};
		this.current = { task, ride };
		this.hooks.onRide(ride);
		const ended = this.follow(task, request.autoSelect).finally(() => {
			if (this.current?.task === task) {
				this.current = undefined;
			}
		});
		return { ended };
	}

	// Where a taxi would stop for the two places: the roadside point for one that lies off the
	// road, none for one at the kerb, nothing when the router cannot tell. With the place of a
	// taxi (from), the same route request also tells how long that taxi needs to the pickup
	// (tripOf, waitSeconds)
	async roadsideOf(places: RiderPlaces, from?: GeoPoint): Promise<Roadside> {
		const roads = await this.check(places.pickup, places.dropoff, from);
		return roads.roadside ?? {};
	}

	// How long the drive between the two places is, for the rider to see before requesting; from
	// the route of the road check, so it asks the route service nothing more. Undefined when the
	// router cannot tell or no ride between the places would be requested
	async tripOf(places: RiderPlaces): Promise<TripEstimate | undefined> {
		const roads = await this.check(places.pickup, places.dropoff);
		return roads.trip;
	}

	// The road check for two places: the one kept if they are the places it was made for (and,
	// asked with a taxi's place, made with that one), else a new one, kept if the route service
	// answered
	private async check(
		pickup: GeoPoint,
		dropoff: GeoPoint,
		from?: GeoPoint,
	): Promise<RoadCheck> {
		const same = (a: GeoPoint, b: GeoPoint) =>
			a.latE7 === b.latE7 && a.lonE7 === b.lonE7;
		const { checked } = this;
		if (
			checked !== undefined &&
			same(checked.stops[0], pickup) &&
			same(checked.stops[1], dropoff) &&
			(from === undefined ||
				(checked.from !== undefined && same(checked.from, from)))
		) {
			return checked.roads;
		}
		const roads = await checkRoads(
			this.router,
			[pickup, dropoff],
			this.config,
			from,
		);
		if (roads.refusal !== undefined || roads.roadside !== undefined) {
			this.checked = {
				stops: [pickup, dropoff],
				...(from === undefined ? {} : { from }),
				roads,
			};
		}
		return roads;
	}

	// Choose mode: take one of the ranked options
	async select(taskId: string, optionId: string): Promise<void> {
		await this.taskOf(taskId).select(optionId);
	}

	// Delete the request, which cancels the task; a rider who waited for a taxi waits no longer
	async cancel(taskId: string): Promise<void> {
		const task = this.taskOf(taskId);
		this.endWaiting();
		await task.cancel();
	}

	// * * * * * * * * * * * * * * * * * *
	// Waiting for a free taxi
	// * * * * * * * * * * * * * * * * * *

	// No taxi took the last request: request the same ride, at the places given, again
	// config.waitRetryMs after each request no taxi took, until a taxi is assigned or offers come
	// to choose from. Waiting also ends when a request ends otherwise (no zone covers the pickup,
	// the ride was cancelled), is refused by the road check, or fails
	waitForTaxi(places: RiderPlaces): void {
		if (this.current !== undefined || this.requesting) {
			throw new Error("A ride is under way: there is no taxi to wait for");
		}
		if (this.waiting !== undefined) {
			return;
		}
		if (this.lastRequest === undefined) {
			throw new Error("No ride was requested yet");
		}
		this.lastRequest = { ...this.lastRequest, ...places };
		this.waiting = { since: new Date().toISOString(), tries: 0 };
		this.scheduleTry();
	}

	// The rider stops waiting: no more requests, and a request still collecting offers is
	// cancelled. Nothing to do if the rider does not wait
	// The ride under way, if any: from the request until it ends
	get currentRide(): Ride | undefined {
		return this.current?.ride;
	}

	// The rider leaves (signs out): no more waiting, and a ride under way cancelled
	async leave(): Promise<void> {
		await this.stopWaiting();
		const current = this.current;
		if (current !== undefined) {
			this.endWaiting();
			await current.task.cancel();
		}
	}

	async stopWaiting(): Promise<void> {
		if (this.waiting === undefined) {
			return;
		}
		this.endWaiting();
		const current = this.current;
		if (
			current !== undefined &&
			(current.ride.phase === undefined || current.ride.phase === "collecting")
		) {
			await current.task.cancel();
		}
	}

	// The next request while waiting, after config.waitRetryMs at the simulation's speed
	private scheduleTry(): void {
		const waiting = this.waiting;
		if (waiting === undefined) {
			return;
		}
		const waitMs = this.scaled(this.config.waitRetryMs);
		const nextTryAt = new Date(Date.now() + waitMs);
		waiting.timer = setTimeout(() => {
			this.tryAgain().catch((error) => {
				this.endWaiting();
				this.hooks.onError?.(error);
			});
		}, waitMs);
		this.hooks.onWaiting?.({
			since: waiting.since,
			tries: waiting.tries,
			nextTryAt: nextTryAt.toISOString(),
		});
	}

	// Request the ride again; wait on if no taxi takes it either
	private async tryAgain(): Promise<void> {
		const waiting = this.waiting;
		const request = this.lastRequest;
		if (waiting === undefined || request === undefined) {
			return;
		}
		waiting.timer = undefined;
		waiting.tries++;
		this.hooks.onWaiting?.({ since: waiting.since, tries: waiting.tries });
		const started = await this.request(request);
		// Refused by the road check, which says why
		if (started === undefined) {
			this.endWaiting();
			return;
		}
		this.hooks.onRetry?.(started.ended);
		const ended = await started.ended;
		// Ended meanwhile: a taxi was found, or the rider stopped waiting
		if (this.waiting !== waiting) {
			return;
		}
		if (ended.phase === "noOffers") {
			this.scheduleTry();
		} else {
			this.endWaiting();
		}
	}

	private endWaiting(): void {
		if (this.waiting === undefined) {
			return;
		}
		clearTimeout(this.waiting.timer);
		this.waiting = undefined;
		this.hooks.onWaiting?.(undefined);
	}

	private taskOf(taskId: string): TaskHandle {
		if (this.current === undefined || this.current.task.taskId !== taskId) {
			throw new Error(`No ride ${taskId} under way`);
		}
		return this.current.task;
	}

	// Follow the ride through the task handle until it ends
	private follow(task: TaskHandle, autoSelect: boolean): Promise<Ride> {
		return new Promise<Ride>((resolve, reject) => {
			task.ready.catch(reject);
			let selecting = false;

			// Every change replaces the ride as the rider sees it; the ride is over once the handle
			// has all it needs (hivemind_sdk/_hivemind_sdk.md, The handle closes itself)
			const update = (change: Partial<Ride>) => {
				const current = this.current;
				if (current === undefined || current.task !== task) {
					return;
				}
				current.ride = { ...current.ride, ...change };
				this.hooks.onRide(current.ride);
				// A taxi was found: a rider who waited for one waits no longer
				if (
					current.ride.phase === "assigned" ||
					current.ride.phase === "awaitingSelection"
				) {
					this.endWaiting();
				}
				if (hasEnded(current.ride)) {
					resolve(current.ride);
				}
			};

			task.onState((state) => {
				update({
					phase: state.phase as TaskPhase,
					options: optionsOf(state),
					...(state.search === undefined ? {} : { search: state.search }),
					...(state.selectBy === undefined ? {} : { selectBy: state.selectBy }),
					...(state.assignedAgent === undefined
						? {}
						: { assignedAgent: state.assignedAgent }),
					...(state.failureReason === undefined
						? {}
						: { failureReason: state.failureReason }),
				});
				// The state is written again until the space shows it; select once
				if (autoSelect && state.phase === "awaitingSelection" && !selecting) {
					selecting = true;
					selectBest(task, state, this.config).catch(reject);
				}
			});
			task.onAssignment((assignment) => {
				const terms = termsOf(assignment.terms);
				if (terms !== undefined) {
					update({ terms });
				}
			});
			// A report without an arrival time takes the earlier report's away
			task.onProgress(({ status, eta }) => {
				const current = this.current;
				if (eta === undefined && current?.task === task) {
					// A new ride without it: the one before is the hooks' to keep
					const { progressEta: _earlier, ...rest } = current.ride;
					current.ride = rest;
				}
				update({
					progress: status,
					...(eta === undefined ? {} : { progressEta: eta }),
				});
			});
		});
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The ranked options, with each ride offer's pickup time and price
function optionsOf(state: TaskState): RideOption[] {
	return (state.options ?? []).map(({ optionId, agent, score, terms }) => {
		const offer = hivemind.mobility.ride.offer.safeParse(terms);
		return {
			optionId,
			agent,
			score,
			...(offer.success
				? {
						pickupEtaSeconds: offer.value.pickupEtaSeconds,
						tripDurationSeconds: offer.value.tripDurationSeconds,
						priceMinor: offer.value.price.amountMinor,
						currency: offer.value.price.currency,
					}
				: {}),
		};
	});
}

// The assignment's terms, when they are a ride offer
function termsOf(terms: unknown): RideTerms | undefined {
	const offer = hivemind.mobility.ride.offer.safeParse(terms);
	if (!offer.success) {
		return undefined;
	}
	const { price, vehicle } = offer.value;
	return {
		pickupEtaSeconds: offer.value.pickupEtaSeconds,
		tripDurationSeconds: offer.value.tripDurationSeconds,
		tripDistanceMeters: offer.value.tripDistanceMeters,
		priceMinor: price.amountMinor,
		currency: price.currency,
		vehicleModel: vehicle.model,
		...(vehicle.plate === undefined ? {} : { plate: vehicle.plate }),
	};
}

// Why the rider's app does not request a ride: a stop (pickup, dropoff) farther than
// maxOffRoadMeters from any road the router finds, or no road joining the two. When the service
// answers that no road joins them, the app asks for each stop alone to tell whether one lies too
// far off. Without a router, or when it does not answer, the app cannot tell and requests the
// ride; the taxis then drive in straight lines.
// Where the stops are near enough, it also says where each meets the road, for those at least
// roadsideMinMeters off it, and how long the drive between them is.
async function checkRoads(
	router: RoadRouter | undefined,
	stops: [GeoPoint, GeoPoint],
	config: DemoConfig,
	from?: GeoPoint,
): Promise<RoadCheck> {
	const { maxOffRoadMeters, roadsideMinMeters } = config;
	if (router === undefined) {
		return {};
	}
	// With a taxi's place in front, one request also gives the taxi's way to the pickup
	const answer = await router.route(
		from === undefined ? stops : [from, ...stops],
	);
	if (answer === undefined) {
		return {};
	}
	// No road, asked with a taxi's place: it may be the taxi's place that no road reaches, so
	// the ride is asked for alone
	if (answer === NO_ROAD && from !== undefined) {
		return checkRoads(router, stops, config);
	}
	// The taxi's way to the pickup, then the ride's own legs
	let approach: RoadRoute | undefined;
	let legs: RoadRoute[] | typeof NO_ROAD = answer;
	if (from !== undefined && answer !== NO_ROAD) {
		[approach, ...legs] = answer;
	}
	const far =
		legs === NO_ROAD
			? await stopsFarAlone(router, stops, maxOffRoadMeters)
			: stopsFarFromRoad(legs, maxOffRoadMeters);
	if (far === undefined) {
		return {};
	}
	if (far.length > 0) {
		return { refusal: far.map((stop) => NO_ROAD_NEAR[stop]).join(". ") };
	}
	if (legs === NO_ROAD) {
		return { refusal: NO_ROAD_BETWEEN };
	}
	const [pickup, dropoff] = roadsideStops(legs);
	const offRoad = (stop: GeoPoint, roadside: GeoPoint | undefined) =>
		roadside !== undefined &&
		straightLineDistance(stop, roadside) >= roadsideMinMeters;
	const [ride] = legs;
	return {
		roadside: {
			...(offRoad(stops[0], pickup) ? { pickup } : {}),
			...(offRoad(stops[1], dropoff) ? { dropoff } : {}),
		},
		...(ride === undefined
			? {}
			: {
					trip: {
						durationSeconds: Math.round(durationOf(ride)),
						distanceMeters: Math.round(lengthOf(ride)),
						...(approach === undefined
							? {}
							: { waitSeconds: Math.round(durationOf(approach)) }),
					},
				}),
	};
}

// The stops, by index, that lie farther than maxMeters off the road, each asked for alone as a
// route from the stop to itself; undefined if none is too far and the router did not answer for
// one of them, so the app cannot tell
async function stopsFarAlone(
	router: RoadRouter,
	stops: GeoPoint[],
	maxMeters: number,
): Promise<number[] | undefined> {
	const far: number[] = [];
	let unknown = false;
	for (const [index, stop] of stops.entries()) {
		const alone = await router.route([stop, stop]);
		if (alone === undefined) {
			unknown = true;
		} else if (
			alone === NO_ROAD ||
			stopsFarFromRoad(alone, maxMeters).length > 0
		) {
			far.push(index);
		}
	}
	return far.length === 0 && unknown ? undefined : far;
}

// Choose mode without a rider at the page: take the best-ranked option after a short look
async function selectBest(
	task: TaskHandle,
	state: TaskState,
	config: DemoConfig,
): Promise<void> {
	const [best] = state.options ?? [];
	if (best === undefined) {
		return;
	}
	await new Promise((resolve) => setTimeout(resolve, config.selectionDelayMs));
	await task.select(best.optionId);
}

// An end phase, and for a result the taxi reported (completed, or failed by the taxi) also its
// final report
function hasEnded({
	phase,
	assignedAgent,
	progress,
	failureReason,
}: Ride): boolean {
	if (phase === undefined || !isEndPhase(phase)) {
		return false;
	}
	// The SDK handle's rule: only a result the agent reported has a report still to come
	const reportedByAgent =
		phase === "completed" ||
		(phase === "failed" &&
			(failureReason === undefined || failureReason === "agentReported"));
	return !reportedByAgent || assignedAgent === undefined || progress === phase;
}
