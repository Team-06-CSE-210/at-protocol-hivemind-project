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

export interface DemoState {
	zones: Zone[];
	taxis: Taxi[];
	ride?: Ride;
	steps: ProtocolStep[];
}

export const EMPTY_DEMO_STATE: DemoState = { zones: [], taxis: [], steps: [] };

// Apply one event. A snapshot replaces everything, so a reconnect starts from the runner's state.
// Keeps at most maxSteps protocol steps, the latest.
export function applyDemoEvent(
	state: DemoState,
	event: DemoEvent,
	maxSteps: number,
): DemoState {
	switch (event.type) {
		case "snapshot": {
			const { zones, taxis, ride, steps } = event;
			return { zones, taxis, ride, steps: steps.slice(-maxSteps) };
		}
		case "taxiMoved":
			return {
				...state,
				taxis: state.taxis.map((taxi) =>
					taxi.did === event.did ? { ...taxi, position: event.position } : taxi,
				),
			};
		case "ride":
			return { ...state, ride: event.ride };
		case "step":
			return { ...state, steps: [...state.steps, event.step].slice(-maxSteps) };
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Readers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Display name of a taxi by DID; the DID itself for an account the map does not know
export function taxiNameOf(state: DemoState, did: string): string {
	return state.taxis.find((taxi) => taxi.did === did)?.displayName ?? did;
}
