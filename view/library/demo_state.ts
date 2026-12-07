import type {
	DemoEvent,
	ProtocolStep,
	Ride,
	Taxi,
	Zone,
} from "../../demo/autonomous_taxi/demo_events";

// The map's copy of the demo, built from the runner's event stream (demo_events.ts).
// Used by: components/demo_view.tsx

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// State
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A protocol step with a key that stays the same while the list grows, for React
export interface ListedStep extends ProtocolStep {
	key: number;
}

export interface DemoState {
	zones: Zone[];
	taxis: Taxi[];
	ride?: Ride;
	// Why the rider's app did not request the ride, if it did not
	refusal?: string;
	steps: ListedStep[];
	// Key of the next step that arrives
	nextStepKey: number;
	// Anomalies on the protocol: in the snapshot's steps, and every one since
	anomalies: number;
}

export const EMPTY_DEMO_STATE: DemoState = {
	zones: [],
	taxis: [],
	steps: [],
	nextStepKey: 0,
	anomalies: 0,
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
			const { zones, taxis, ride, refusal, steps } = event;
			const listed = steps
				.slice(-maxSteps)
				.map((step, key) => ({ ...step, key }));
			return {
				zones,
				taxis,
				ride,
				refusal,
				steps: listed,
				nextStepKey: listed.length,
				anomalies: steps.filter(({ kind }) => kind === "anomaly").length,
			};
		}
		case "taxiMoved":
			return {
				...state,
				taxis: state.taxis.map((taxi) =>
					taxi.did === event.did ? { ...taxi, position: event.position } : taxi,
				),
			};
		case "taxiCourse":
			return {
				...state,
				taxis: state.taxis.map((taxi) =>
					taxi.did === event.did ? { ...taxi, course: event.course } : taxi,
				),
			};
		case "rideRefused":
			return { ...state, refusal: event.reason };
		case "ride":
			return { ...state, ride: event.ride };
		case "step":
			return {
				...state,
				steps: [
					...state.steps,
					{ ...event.step, key: state.nextStepKey },
				].slice(-maxSteps),
				nextStepKey: state.nextStepKey + 1,
				anomalies: state.anomalies + (event.step.kind === "anomaly" ? 1 : 0),
			};
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Readers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Display name of a taxi by DID; the DID itself for an account the map does not know
export function taxiNameOf(state: DemoState, did: string): string {
	return state.taxis.find((taxi) => taxi.did === did)?.displayName ?? did;
}
