// The event stream from the demo runner (D1, run_demo.ts) to the demo page (D2, view/): one JSON
// object per server-sent event, and the commands the page posts back. Type-only, so the view
// imports it without pulling in any runner code.
// Used by: demo/autonomous_taxi/run_demo.ts, event_stream.ts, demo_commands.ts,
// coordinator_view.ts, view/
//
// The types stand alone on purpose: the view type-checks this file without the generated lexicon
// code, which exists only after the root build. Geo shapes and phases have the same form as in the
// lexicons (com.hivemind-network.defs, coordinator.taskState), so the runner passes records on as
// they are.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Places and zones
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Degrees times 10^7 as integers, as in com.hivemind-network.defs#geoPoint
export interface GeoPoint {
	latE7: number;
	lonE7: number;
}

// A feed's coverage area, as in feed.declaration (defs#geoCircle or defs#geoPolygon)
export type Coverage =
	| {
			$type: "com.hivemind-network.defs#geoCircle";
			center: GeoPoint;
			radiusMeters: number;
	  }
	| { $type: "com.hivemind-network.defs#geoPolygon"; points: GeoPoint[] };

// A zone: one feed declaration, and the feed space the coordinator dispatches into
export interface Zone {
	// AT-URI of the feed.declaration record
	uri: string;
	displayName: string;
	// Its colour on the map, and the colour of the taxis that cruise in it (zone_colors.ts)
	color: string;
	coverage: Coverage;
	access: "public" | "private";
	// Display name of the feed owner that declared it
	ownerName: string;
	// How long the coordinator collects offers after dispatching into it
	answerWindowMs: number;
	// Operators whose taxis follow it
	operatorDids: string[];
	// Private zones: whether the feed owner allows the rider to post requests into it
	riderAllowed?: boolean;
	// Whether the zone takes only rides that start and end in it (ADR-014)
	coversWholeTask?: boolean;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Operators and taxis
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// An organization that registered as operator and enrolled taxis as its agents
export interface Operator {
	did: string;
	displayName: string;
	// Its registration status at the coordinator
	status: string;
	taxiDids: string[];
	invoice: Invoice;
}

// What operators pay Hivemind in the demo: a share of the fare of every ride one of their taxis
// completes (ride_fees.ts); riders pay nothing
export interface BillingPlan {
	currency: string;
	// Hivemind's share of a completed ride's fare, in percent
	rideFeePercent: number;
}

// What an operator owes so far: the rides its taxis completed in this run, their fares, and
// Hivemind's share of them. Amounts in minor units (cents)
export interface Invoice {
	completedRides: number;
	faresMinor: number;
	feeMinor: number;
}

// The way a taxi drives on a ride, from the start of its current leg to the dropoff
export interface Course {
	points: GeoPoint[];
	// Along the roads, from the route service; false: straight lines
	onRoads: boolean;
	// Index in points where the current leg ends (the pickup, or the dropoff on the last leg):
	// the map looks for the taxi on this leg only, as the next leg may pass the same roads
	legEnd: number;
	// Along the roads: the credit the route service's terms ask the map to show
	attribution?: string;
}

// What a taxi is doing, as its records show it: idle, offered (an accept is out), assigned, or
// the latest agent.progress status of its ride (enRoute, arrived, inProgress)
export type TaxiStatus =
	| "idle"
	| "offered"
	| "assigned"
	| "enRoute"
	| "arrived"
	| "inProgress";

// Fares in minor units (cents), as in the ride offers
export interface Pricing {
	currency: string;
	baseFareMinor: number;
	perKilometerMinor: number;
	perMinuteMinor: number;
}

// An agent of the fleet, as its public agent.profile and the fleet file name it
export interface Taxi {
	did: string;
	displayName: string;
	operatorDid: string;
	// Display name of the operator that enrolled it
	operatorName: string;
	// AT-URI of the zone it belongs to, and its colour on the map: the zone's, in its operator's
	// shade there (zone_colors.ts). No zone for a taxi whose operator follows no feed
	zone?: string;
	color: string;
	model: string;
	plate: string;
	seats: number;
	pricing: Pricing;
	position: GeoPoint;
	status: TaxiStatus;
	// Its course while on a ride; none when it has no ride
	course?: Course;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// The ride
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Phases of coordinator.taskState (task_lifecycle.md)
export type TaskPhase =
	| "collecting"
	| "awaitingSelection"
	| "assigned"
	| "completed"
	| "cancelled"
	| "failed"
	| "noCoverage"
	| "noOffers"
	| "expired";

// One ranked option of taskState, with the ride offer's terms when they parse
export interface RideOption {
	optionId: string;
	agent: string;
	// 0 to 1000; it ranks this task's options only
	score: number;
	pickupEtaSeconds?: number;
	tripDurationSeconds?: number;
	priceMinor?: number;
	currency?: string;
}

// The terms of an assigned ride (mobility.ride#offer), as the rider reads them in the assignment
export interface RideTerms {
	pickupEtaSeconds: number;
	tripDurationSeconds: number;
	tripDistanceMeters: number;
	priceMinor: number;
	currency: string;
	vehicleModel: string;
	plate?: string;
}

// Where the next ride starts and ends; the page moves them
export interface RiderPlaces {
	pickup: GeoPoint;
	dropoff: GeoPoint;
	// The address near each, for the viewer only (place_names.ts); the protocol carries the
	// coordinates. None while it is looked up, or when the service knows none
	pickupAddress?: string;
	dropoffAddress?: string;
	// Where the taxi would stop for each, when the place itself lies off the road: the roadside
	// point the rider's app suggests, and requests the ride with
	pickupRoadside?: GeoPoint;
	dropoffRoadside?: GeoPoint;
	// The drive from the pickup to the dropoff along the roads, in simulated seconds and in
	// meters, before any taxi has offered: from the route the rider's app checked the roads
	// with. A taxi's own figures come with its offer
	tripSeconds?: number;
	tripMeters?: number;
	// Simulated seconds the nearest free taxi needed to the pickup along the roads when the
	// places were last looked at (run_demo.ts picks the taxi; the same route request tells the
	// time); none when no free taxi was near enough
	waitSeconds?: number;
}

// The ride as the rider's app sees it: only what the requester's task handle reads from the task
// space, plus what the rider asked for. Sent whole on every change.
export interface Ride {
	taskId: string;
	selectionMode: "auto" | "choose";
	// The stops the request carries: the roadside points where the rider's own places lie off
	// the road
	pickup: GeoPoint;
	dropoff: GeoPoint;
	// Where the rider set the pickup and the destination, when the request carries a roadside
	// point instead
	riderPickup?: GeoPoint;
	riderDropoff?: GeoPoint;
	passengers: number;
	phase?: TaskPhase;
	// How widely the coordinator searches (taskState#search, ADR-017): the batch under way, of how
	// many, and the taxis asked so far; kept in the end phase
	search?: { batch: number; batches: number; candidates: number };
	// Ranked options in choose mode, best first
	options: RideOption[];
	// Choose mode: the deadline for the selection
	selectBy?: string;
	assignedAgent?: string;
	// The accepted offer, as the assignment in the task space states it
	terms?: RideTerms;
	// Latest agent.progress status of the assigned taxi (accepted, enRoute, arrived, …)
	progress?: string;
	// When the taxi expects to reach the stop it is driving to, from the same report
	// (agent.progress#eta), in real time: the pickup while enRoute, the dropoff while inProgress
	progressEta?: string;
	// Why the ride failed (taskState.failureReason: agentReported, agentDidNotStart, …)
	failureReason?: string;
}

// A new time scale and when it takes effect: at the next assignment round (ADR-012)
export interface NextTimeScale {
	timeScale: number;
	at: string;
}

// One answer to a call for offers, as the coordinator received it in its offer intake
export interface TaskOffer {
	agent: string;
	decision: "accept" | "decline";
	declineReason?: string;
	pickupEtaSeconds?: number;
	priceMinor?: number;
	currency?: string;
}

// A task as the coordinator sees it, from the protocol log: which zones it called for offers in,
// the answers, and its phase. No participant sees all of this.
export interface CoordinatorTask {
	taskId: string;
	// AT-URIs of the zones it dispatched into
	dispatchedZones: string[];
	// DIDs of the taxis its calls for offers name, as far as the search widened (ADR-017); none
	// for a call that names no one in particular, which every taxi of the zones may answer
	candidates?: string[];
	offers: TaskOffer[];
	// The taxi the coordinator signed the assignment for
	assignedAgent?: string;
	phase?: TaskPhase;
	respondBy?: string;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Protocol steps
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Where it happened: a public repo (firehose), a call to the coordinator, or one of its spaces
export type StepPlace =
	| "public record"
	| "coordinator call"
	| "request intake"
	| "offer intake"
	| "feed space"
	| "task space";

// What a step is: a record or a call, a task reaching its next step (timing), or a record that
// breaks a rule of the protocol (anomaly). Records, timings and anomalies come from the
// coordinator's protocol log (core/protocol/interfaces/internal/protocol_log.ts), calls from the
// demo runner.
export type StepKind = "record" | "call" | "timing" | "anomaly";

// Who acted, for the page's filters: onboarding (feeds, operators, taxis), the rider, the
// coordinator, the taxis, the task's timings, broken rules
export type StepCategory =
	| "setup"
	| "rider"
	| "coordinator"
	| "taxi"
	| "timing"
	| "anomaly";

// A record a step is about: where it lives and, when the observer logs records, its content
export interface StepRecord {
	collection: string;
	action: "create" | "update" | "delete";
	author: string;
	rkey: string;
	// The space, for a record in a space
	space?: string;
	value?: unknown;
}

// One step on the protocol, in words
export interface ProtocolStep {
	// Number in this run, in the order the runner saw the steps
	id: number;
	// ISO time the protocol observer (for calls: the demo runner) saw it
	at: string;
	kind: StepKind;
	category: StepCategory;
	// Where it happened, for records and calls
	place?: StepPlace;
	// Display name of the account that wrote the record, made the call or broke the rule
	actor?: string;
	summary: string;
	// Task it belongs to, if any
	taskId?: string;
	record?: StepRecord;
	// The protocol log entry as the coordinator's observer wrote it (records, timings, anomalies)
	logEntry?: unknown;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Events
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A number a command carries lies between min and max, both included
export interface Bounds {
	min: number;
	max: number;
}

// What the page's commands may ask for (config/demo_config.ts, commandLimits). The runner checks
// every command against them (demo_commands.ts) and sends them in the snapshot, so the page
// offers no more than the runner takes
export interface CommandLimits {
	// setAnswerWindow, in milliseconds
	answerWindowMs: Bounds;
	// setTimeScale, in simulated seconds per real second
	timeScale: Bounds;
	// requestRide
	passengers: Bounds;
}

export type DemoEvent =
	// The whole current state: the first event every page receives
	| {
			type: "snapshot";
			zones: Zone[];
			operators: Operator[];
			billingPlan: BillingPlan;
			taxis: Taxi[];
			riderPlaces: RiderPlaces;
			ride?: Ride;
			// Why the rider's app did not request the latest ride, if it did not
			refusal?: string;
			tasks: CoordinatorTask[];
			steps: ProtocolStep[];
			// Simulated seconds per real second
			timeScale: number;
			// A new time scale, waiting for the next assignment round
			nextTimeScale?: NextTimeScale;
			// Name of the route service, if any
			routing?: string;
			limits: CommandLimits;
			// While the runner starts: how far it is; none once the demo runs
			setup?: DemoSetup;
			// The crowd of riders besides the page's, if there is one
			crowd?: CrowdStats;
			// How the network's requests went in the latest assignment rounds
			monitor?: RequestMonitorView;
			// Its riders who wait at their pickups
			crowdRiders?: CrowdRider[];
			// Who this page is signed in as; the ride, the places, the tasks and the protocol steps
			// with a task are this person's own
			you?: { name: string };
			// How many people use the demo now, and whether they share it
			presence?: Presence;
			// The other people's riders, where they wait (no destinations)
			riders?: MapRider[];
	  }
	| { type: "zone"; zone: Zone }
	// An operator changed: its status after a payment, or its invoice after a completed ride
	| { type: "operator"; operator: Operator }
	// Taxis moved since the last such event, each to its latest position (DemoConfig.moveBatchMs)
	| { type: "taxisMoved"; moves: TaxiMove[] }
	| { type: "taxiStatus"; did: string; status: TaxiStatus }
	// A taxi starts a leg of its ride (course), or the ride is over (none)
	| { type: "taxiCourse"; did: string; course?: Course }
	| { type: "riderPlaces"; places: RiderPlaces }
	// The rider's app did not request the ride, and tells the rider why
	| { type: "rideRefused"; reason: string }
	| { type: "ride"; ride: Ride }
	| { type: "coordinatorTask"; task: CoordinatorTask }
	| { type: "step"; step: ProtocolStep }
	// The time scale now, and a new one that waits for the next assignment round, if any
	| { type: "timeScale"; timeScale: number; next?: NextTimeScale }
	// The runner starts (setup), or now runs (none); a new snapshot with the scene follows
	| { type: "setup"; setup?: DemoSetup }
	| { type: "crowd"; crowd: CrowdStats }
	// A new assignment round began, or requests were decided in the one under way
	| { type: "monitor"; monitor: RequestMonitorView }
	// A rider of the crowd started or stopped waiting at the pickup, or learned its taxi: all who
	// wait now
	| { type: "crowdRiders"; riders: CrowdRider[] }
	| { type: "presence"; presence: Presence }
	// The people's riders now, every DemoConfig.ridersSyncMs at most; a page leaves out its own
	| { type: "riders"; riders: MapRider[] }
	// This page's session ended (signed out, or idle too long); the page signs in again
	| { type: "signedOut"; reason: string };

// One taxi's new position
export interface TaxiMove {
	did: string;
	position: GeoPoint;
}

// How far the runner is while it starts: the taxis that follow their feeds, and the riders of the
// crowd registered, of how many
export interface DemoSetup {
	taxisReady: number;
	taxis: number;
	ridersReady: number;
	riders: number;
}

// The requests decided in one assignment round of the coordinator (ADR-012), everyone's: the
// crowd's and each person's
export interface MonitorStep {
	// Assigned after the first search, after the second, and so on (ADR-017: each later search
	// asks more taxis); a request that asks for the widest search at once counts under the last
	assignedBySearch: number[];
	// Ended with no taxi found (noOffers)
	unassigned: number;
}

// The latest assignment rounds for the page's Info tab (request_monitor.ts)
export interface RequestMonitorView {
	// A round's length now, in real milliseconds; it changes with the time scale
	stepMs: number;
	// Oldest first; the last one is the round under way
	steps: MonitorStep[];
	// Every request decided since the demo started
	totals: MonitorStep;
}

// The crowd of riders besides the page's (crowd.ts): how many, and how their rides went
export interface CrowdStats {
	riders: number;
	requests: number;
	assigned: number;
	completed: number;
	noOffers: number;
	otherEnds: number;
}

// How many people have the demo page open now, and whether they share it: with
// DemoConfig.sharedFrom of them or more, there is no crowd, the free taxis park (or keep cruising,
// with a route service of the deployment's own), the time scale is fixed and the settings everyone
// shares are locked (lockedReason says why)
export interface Presence {
	people: number;
	shared: boolean;
	lockedReason?: string;
}

// A person's rider on the map: their name, and where they wait for a taxi (their pickup, until
// their taxi has them on board). Never their destination
export interface MapRider {
	name: string;
	pickup: GeoPoint;
	// DID of the taxi coming for them, once one is assigned
	taxi?: string;
}

// A rider of the crowd who waits at the pickup: from the request until the taxi has them on board
// or the ride ends without them
export interface CrowdRider {
	taskId: string;
	pickup: GeoPoint;
	// DID of the taxi assigned, once one is
	taxi?: string;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Commands
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// What the page asks the runner to do, posted as JSON to the command endpoint
export type DemoCommand =
	| { type: "setPickup"; point: GeoPoint }
	| { type: "setDropoff"; point: GeoPoint }
	// chooseFromBest: choose mode, the rider picks from the ranked options; else auto mode. The
	// places as the page shows them, which may be newer than the runner's (setPickup, setDropoff)
	| {
			type: "requestRide";
			passengers: number;
			chooseFromBest: boolean;
			pickup?: GeoPoint;
			dropoff?: GeoPoint;
	  }
	| { type: "selectOption"; taskId: string; optionId: string }
	| { type: "cancelRide"; taskId: string }
	// No taxi took the last request: request it once more, with a search from the nearest taxis
	| { type: "searchAgain" }
	| { type: "setAnswerWindow"; zoneUri: string; answerWindowMs: number }
	| { type: "setRiderAllowed"; zoneUri: string; allowed: boolean }
	| { type: "setTimeScale"; timeScale: number }
	// An operator's payment fails (suspended) or succeeds again
	| { type: "setOperatorSuspended"; operatorDid: string; suspended: boolean };
