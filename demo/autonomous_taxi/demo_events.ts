// The event stream from the demo runner (D1, run_demo.ts) to the map (D2, view/): one JSON object
// per server-sent event. Type-only, so the view imports it without pulling in any runner code.
// Used by: demo/autonomous_taxi/run_demo.ts, view/components/demo_view.tsx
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
	coverage: Coverage;
	access: "public" | "private";
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Taxis and the ride
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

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

// An agent of the fleet, as its public agent.profile names it
export interface Taxi {
	did: string;
	displayName: string;
	// Display name of the operator that enrolled it
	operatorName: string;
	position: GeoPoint;
	// Its course while on a ride; none when it has no ride
	course?: Course;
}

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

// The ride as the rider's app sees it: only what the requester's task handle reads from the task
// space, plus the pickup and dropoff the rider asked for. Sent whole on every change.
export interface Ride {
	taskId: string;
	selectionMode: "auto" | "choose";
	pickup: GeoPoint;
	dropoff: GeoPoint;
	phase?: TaskPhase;
	// Ranked options in choose mode: the agent's DID and its score (0 to 1000)
	options: { agent: string; score: number }[];
	assignedAgent?: string;
	// Latest agent.progress status of the assigned taxi (accepted, enRoute, arrived, …)
	progress?: string;
	// Why the ride failed (taskState.failureReason: agentReported, agentDidNotStart, …)
	failureReason?: string;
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

// One step on the protocol, in words
export interface ProtocolStep {
	// ISO time the protocol observer (for calls: the demo runner) saw it
	at: string;
	kind: StepKind;
	// Where it happened, for records and calls
	place?: StepPlace;
	// Display name of the account that wrote the record, made the call or broke the rule
	actor?: string;
	summary: string;
	// Task it belongs to, if any
	taskId?: string;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Events
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export type DemoEvent =
	// The whole current state: the first event every map receives
	| {
			type: "snapshot";
			zones: Zone[];
			taxis: Taxi[];
			ride?: Ride;
			// Why the rider's app did not request the ride, if it did not
			refusal?: string;
			steps: ProtocolStep[];
	  }
	| { type: "taxiMoved"; did: string; position: GeoPoint }
	// The rider's app did not request the ride, and tells the rider why
	| { type: "rideRefused"; reason: string }
	// A taxi starts a leg of its ride (course), or the ride is over (none)
	| { type: "taxiCourse"; did: string; course?: Course }
	| { type: "ride"; ride: Ride }
	| { type: "step"; step: ProtocolStep };
