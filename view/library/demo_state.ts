import type {
	BillingPlan,
	CommandLimits,
	CoordinatorTask,
	CrowdRider,
	CrowdStats,
	DemoEvent,
	DemoSetup,
	MapRider,
	NextTimeScale,
	Operator,
	Presence,
	ProtocolStep,
	RequestMonitorView,
	Ride,
	RiderPlaces,
	Taxi,
	Zone,
} from "../../demo/autonomous_taxi/demo_events";

// The page's copy of the demo, built from the runner's event stream (demo_events.ts).
// Used by: components/demo_view.tsx

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// State
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface DemoState {
	zones: Zone[];
	operators: Operator[];
	// What operators pay the coordinator; none until the runner's first snapshot
	billingPlan?: BillingPlan;
	taxis: Taxi[];
	riderPlaces?: RiderPlaces;
	ride?: Ride;
	// Why the rider's app did not request the latest ride, if it did not
	refusal?: string;
	tasks: Record<string, CoordinatorTask>;
	steps: ProtocolStep[];
	// Anomalies on the protocol: in the snapshot's steps, and every one since
	anomalies: number;
	timeScale: number;
	// A new time scale, waiting for the next assignment round
	nextTimeScale?: NextTimeScale;
	routing?: string;
	// What the runner's commands may ask for; none until its first snapshot
	limits?: CommandLimits;
	// While the runner starts: how far it is
	setup?: DemoSetup;
	// The crowd of riders besides the page's, if there is one
	crowd?: CrowdStats;
	// Its riders who wait at their pickups
	crowdRiders: CrowdRider[];
	// How the network's requests went in the latest assignment rounds; none until the runner's
	// first snapshot with it
	monitor?: RequestMonitorView;
	// Who this page is signed in as: the name of the session
	you?: { name: string };
	// How many people use the demo now, and whether the settings everyone shares are locked
	presence?: Presence;
	// Where the other people present wait for their taxis; never their destinations. This
	// page's own person is left out
	riders: MapRider[];
}

export const EMPTY_DEMO_STATE: DemoState = {
	zones: [],
	operators: [],
	taxis: [],
	crowdRiders: [],
	riders: [],
	tasks: {},
	steps: [],
	anomalies: 0,
	timeScale: 1,
};

// Apply one event. A snapshot replaces everything, so a reconnect starts from the runner's state.
// Keeps at most maxSteps protocol steps, the latest.
export function applyDemoEvent(
	state: DemoState,
	event: DemoEvent,
	maxSteps: number,
): DemoState {
	switch (event.type) {
		case "snapshot": {
			const steps = event.steps.slice(-maxSteps);
			return {
				zones: event.zones,
				operators: event.operators,
				billingPlan: event.billingPlan,
				taxis: event.taxis,
				riderPlaces: event.riderPlaces,
				ride: event.ride,
				refusal: event.refusal,
				tasks: Object.fromEntries(
					event.tasks.map((task) => [task.taskId, task]),
				),
				steps,
				anomalies: event.steps.filter(({ kind }) => kind === "anomaly").length,
				timeScale: event.timeScale,
				nextTimeScale: event.nextTimeScale,
				routing: event.routing,
				limits: event.limits,
				setup: event.setup,
				crowd: event.crowd,
				crowdRiders: event.crowdRiders ?? [],
				monitor: event.monitor,
				you: event.you,
				presence: event.presence,
				riders: othersOf(event.riders ?? [], event.you),
			};
		}
		case "zone":
			return {
				...state,
				zones: state.zones.map((zone) =>
					zone.uri === event.zone.uri ? event.zone : zone,
				),
			};
		case "operator":
			return {
				...state,
				operators: state.operators.map((operator) =>
					operator.did === event.operator.did ? event.operator : operator,
				),
			};
		// Many taxis at once: one new state for all of them
		case "taxisMoved": {
			const moved = new Map(
				event.moves.map(({ did, position }) => [did, position]),
			);
			return {
				...state,
				taxis: state.taxis.map((taxi) => {
					const position = moved.get(taxi.did);
					return position === undefined ? taxi : { ...taxi, position };
				}),
			};
		}
		case "setup":
			return { ...state, setup: event.setup };
		case "crowd":
			return { ...state, crowd: event.crowd };
		case "crowdRiders":
			return { ...state, crowdRiders: event.riders };
		case "monitor":
			return { ...state, monitor: event.monitor };
		case "presence":
			return { ...state, presence: event.presence };
		case "riders":
			return { ...state, riders: othersOf(event.riders, state.you) };
		case "taxiStatus":
			return updateTaxi(state, event.did, { status: event.status });
		case "taxiCourse":
			return updateTaxi(state, event.did, { course: event.course });
		case "riderPlaces":
			return { ...state, riderPlaces: event.places };
		case "rideRefused":
			return { ...state, refusal: event.reason, ride: undefined };
		case "ride":
			return { ...state, ride: event.ride, refusal: undefined };
		case "coordinatorTask":
			return {
				...state,
				tasks: { ...state.tasks, [event.task.taskId]: event.task },
			};
		case "step":
			return {
				...state,
				steps: [...state.steps, event.step].slice(-maxSteps),
				anomalies: state.anomalies + (event.step.kind === "anomaly" ? 1 : 0),
			};
		case "timeScale":
			return {
				...state,
				timeScale: event.timeScale,
				nextTimeScale: event.next,
			};
		// An event this page does not know, from a newer runner
		default:
			return state;
	}
}

// The people's riders but this page's own
function othersOf(riders: MapRider[], you?: { name: string }): MapRider[] {
	return riders.filter(({ name }) => name !== you?.name);
}

function updateTaxi(
	state: DemoState,
	did: string,
	change: Partial<Taxi>,
): DemoState {
	return {
		...state,
		taxis: state.taxis.map((taxi) =>
			taxi.did === did ? { ...taxi, ...change } : taxi,
		),
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Readers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Display name of a taxi by DID; the DID itself for an account the page does not know
export function taxiNameOf(state: DemoState, did: string): string {
	return state.taxis.find((taxi) => taxi.did === did)?.displayName ?? did;
}

// The rider's places stay where they are while a ride is under way; the runner refuses to move
// them then (rider_app.ts, placesLocked)
export function placesLocked(state: DemoState): boolean {
	return rideUnderWay(state.ride);
}

// Why the settings everyone shares cannot be changed now (several people use the demo); none
// while they can
export function sharedLock(state: DemoState): string | undefined {
	return state.presence?.shared === true
		? (state.presence.lockedReason ??
				"Locked while several people use the demo")
		: undefined;
}

// The ride under way: not yet in an end phase
export function rideUnderWay(ride: Ride | undefined): boolean {
	return (
		ride !== undefined &&
		(ride.phase === undefined ||
			ride.phase === "collecting" ||
			ride.phase === "awaitingSelection" ||
			(ride.phase === "assigned" &&
				ride.progress !== "completed" &&
				ride.progress !== "failed"))
	);
}

// Money in minor units as text, e.g. 1234 USD → $12.34
export function moneyOf(amountMinor: number, currency: string): string {
	return new Intl.NumberFormat(undefined, {
		style: "currency",
		currency,
	}).format(amountMinor / 100);
}
