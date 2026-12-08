import type {
	AgentStatus,
	FeatureValue,
	GeoPoint,
	Nsid,
	ScoringCriterion,
	TypedObject,
} from "./types.js";

/**
 * Two-step offers (ADR-013) for a task type: agents first answer with quick estimates, then the
 * coordinator asks the agents of the best few for precise offers. What a precise offer costs the
 * agents (a ride: one road route request) is the task type's business; the coordinator's load
 * monitor keeps the precise offers it asks for within budgetPerMinute.
 */
export interface RefinementProfile {
	/** What one precise offer costs the agents, in words, e.g. "road route request". */
	readonly unit: string;
	/** Precise offers the agents together can afford per minute; a deployment may set another. */
	readonly budgetPerMinute: number;
	/** Agents asked per task at most; a dispatch names 100 at most, so more count as 100. */
	readonly maxShortlist: number;
	/** How long the agents asked have for their precise offers. */
	readonly refineWindowMs: number;
}

/**
 * The coordinator's half of an application: everything the coordinator must know about one
 * task type. Each lexicon in type_definition/msg_types/applications/ gets exactly one module,
 * e.g. the ride module for com.hivemind-network.mobility.ride.
 *
 * Owner: coordinator. Implemented once per application.
 */
export interface TaskTypeModule<RequestPayload, OfferPayload> {
	/** NSID of the task type's lexicon. */
	readonly taskType: Nsid;

	/**
	 * Check a request payload against the task type's lexicon and its own rules (rides: pickup and
	 * dropoff differ). Throws if invalid. The general lexicons only check that a $type is present.
	 */
	parseRequest(payload: TypedObject): RequestPayload;

	/** Same for an offer payload, which may also be checked against the request it answers. */
	parseOffer(payload: TypedObject, request: RequestPayload): OfferPayload;

	/** Points that must lie inside a feed's coverage for the request to be routed there. Rides: the pickup. */
	routingPoints(request: RequestPayload): GeoPoint[];

	/**
	 * Every place the task takes an agent to. A feed that covers whole tasks
	 * (feed.declaration#coversWholeTask) takes the request only if they all lie inside its coverage
	 * too (ADR-014). Rides: the pickup and the drop-off.
	 */
	servicePoints(request: RequestPayload): GeoPoint[];

	/** The request as agents see it in a dispatch: locations rounded, with uncertaintyMeters set. */
	coarsen(request: RequestPayload): RequestPayload;

	/** Ranking criteria used when the matched feeds set no custom weights. Rides: pickup ETA 50, price 40, trip time 10. */
	readonly defaultCriteria: ScoringCriterion[];

	/** The offer's value for every feature the criteria name. */
	featureValues(offer: OfferPayload): FeatureValue[];

	/** One-line summary for the requester, e.g. "Pickup in 4 min · $14.50". */
	headline(offer: OfferPayload): string;

	/** Two-step offers, if agents of the task type answer quick ones first. None: every offer is final as written. */
	readonly refinement?: RefinementProfile;

	/**
	 * Pre-filtered dispatch (ADR-017): how well an available agent fits a request by its status
	 * (agent.status), lower is better; undefined if it cannot serve the request at all. Cheap and
	 * loose on purpose: it only picks whom to ask, and the agents' offers decide. Rides: the
	 * distance from the vehicle's coarse position to the pickup, for vehicles with seats enough.
	 */
	candidateScore(
		request: RequestPayload,
		status: Pick<AgentStatus, "position" | "capacity">,
	): number | undefined;
}
