import * as hivemind from "../../generated/com/hivemind-network.js";
import type { TaskTypeModule } from "../../interfaces/internal/task_type_module.js";
import type {
	AgentStatus,
	FeatureValue,
	GeoPoint,
	Nsid,
	ScoringCriterion,
	TypedObject,
} from "../../interfaces/internal/types.js";
import {
	coarsenPoint,
	distanceMeters,
} from "../../protocol_config/coarse_location.js";

// The coordinator's half of the task type com.hivemind-network.mobility.ride
// (lexicon: type_definition/msg_types/applications/autonomous_taxi/network/hivemind/mobility/ride.json).
// Robotaxis are the demo, but any vehicle that carries passengers can serve the same rides.

export type RideRequest = hivemind.mobility.ride.Request;
export type RideOffer = hivemind.mobility.ride.Offer;

const RIDE_TASK_TYPE: Nsid = "com.hivemind-network.mobility.ride";

// What a pickup time is compared on top of (scoringCriterion#baseline, ADR-021): 20 minutes.
// Waits compare as 20 min + wait, so 2 min against 6 min is 22 against 26 (a sixth longer), not
// three times as long, and a taxi 10 min further away wins only if its fare is 30 to 40 %
// lower. Without a baseline the nearest taxi would win at almost any price
const PICKUP_ETA_BASELINE_SECONDS = 1_200;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Headline formatting
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Money is stored in the currency's smallest unit; Intl knows how many decimals each currency has
function formatMoney(amountMinor: number, currency: string): string {
	const formatter = new Intl.NumberFormat("en-US", {
		style: "currency",
		currency,
	});
	const decimals = formatter.resolvedOptions().maximumFractionDigits ?? 2;
	return formatter.format(amountMinor / 10 ** decimals);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Task type module
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export const rideTaskType: TaskTypeModule<RideRequest, RideOffer> = {
	taskType: RIDE_TASK_TYPE,

	parseRequest(payload: TypedObject): RideRequest {
		// The lexicon checks shape, integers and ranges
		const request = hivemind.mobility.ride.request.parse(payload);
		// Rules the lexicon cannot express
		if (
			request.pickup.latE7 === request.dropoff.latE7 &&
			request.pickup.lonE7 === request.dropoff.lonE7
		) {
			throw new Error("Ride request: pickup and dropoff are the same point");
		}
		return request;
	},

	parseOffer(payload: TypedObject, request: RideRequest): RideOffer {
		const offer = hivemind.mobility.ride.offer.parse(payload);
		// A vehicle that cannot seat everyone cannot serve the ride
		if (offer.vehicle.seats < request.passengers) {
			throw new Error(
				`Ride offer: ${offer.vehicle.seats} seats for ${request.passengers} passengers`,
			);
		}
		return offer;
	},

	// Feeds are matched by where the ride starts
	routingPoints(request: RideRequest): GeoPoint[] {
		return [request.pickup];
	},

	// A feed that covers whole rides (a campus) takes only those that also end inside it
	servicePoints(request: RideRequest): GeoPoint[] {
		return [request.pickup, request.dropoff];
	},

	// Dispatches show agents a pickup and dropoff rounded to about 500 m; the exact points reach
	// only the winner
	coarsen(request: RideRequest): RideRequest {
		return {
			...request,
			pickup: coarsenPoint(request.pickup),
			dropoff: coarsenPoint(request.dropoff),
		};
	},

	// Default ranking: pickup ETA 50 %, price 40 %, trip time 10 %, all lower is better, each in
	// proportion to the best offer (ADR-021). The pickup time counts on top of PICKUP_ETA_BASELINE
	defaultCriteria: [
		{
			feature: "pickupEtaSeconds",
			weightPercent: 50,
			better: "lower",
			baseline: PICKUP_ETA_BASELINE_SECONDS,
		},
		{ feature: "price", weightPercent: 40, better: "lower" },
		{ feature: "tripDurationSeconds", weightPercent: 10, better: "lower" },
	] satisfies ScoringCriterion[],

	featureValues(offer: RideOffer): FeatureValue[] {
		return [
			{ feature: "pickupEtaSeconds", value: offer.pickupEtaSeconds },
			{ feature: "price", value: offer.price.amountMinor },
			{ feature: "tripDurationSeconds", value: offer.tripDurationSeconds },
		];
	},

	headline(offer: RideOffer): string {
		const pickupMinutes = Math.max(1, Math.round(offer.pickupEtaSeconds / 60));
		const price = formatMoney(offer.price.amountMinor, offer.price.currency);
		return `Pickup in ${pickupMinutes} min · ${price}`;
	},

	// Taxis estimate in straight lines first; the best three per ride ask a route service. Mapbox's
	// Directions API allows 300 requests a minute (https://docs.mapbox.com/api/navigation/directions/);
	// 200 leaves room for the requests riders' apps and assigned taxis make
	refinement: {
		unit: "road route request",
		budgetPerMinute: 200,
		maxShortlist: 3,
		refineWindowMs: 3_000,
	},

	// The vehicles nearest the pickup, as the crow flies from their coarse position, if they have
	// seats enough. Without a position a vehicle comes after those with one; without a capacity
	// of the ride's kind its seats are unknown, and its offer tells
	candidateScore(
		request: RideRequest,
		status: Pick<AgentStatus, "position" | "capacity">,
	): number | undefined {
		const { capacity } = hivemind.mobility.ride;
		const seats =
			status.capacity !== undefined && capacity.isTypeOf(status.capacity)
				? capacity.safeParse(status.capacity)
				: undefined;
		if (seats?.success && seats.value.seats < request.passengers) {
			return undefined;
		}
		return status.position === undefined
			? Number.POSITIVE_INFINITY
			: distanceMeters(status.position, request.pickup);
	},
};
