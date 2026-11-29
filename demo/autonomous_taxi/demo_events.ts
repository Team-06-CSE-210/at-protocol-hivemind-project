// Messages from the demo runner (D1) to the map (D2), one JSON object each.

export interface GeoPoint {
	latE7: number;
	lonE7: number;
}

// A feed's coverage area (circles only for now; feed.declaration also allows polygons)
export interface Zone {
	id: string;
	displayName: string;
	center: GeoPoint;
	radiusMeters: number;
}

export interface Taxi {
	id: string;
	displayName: string;
	position: GeoPoint;
}

// Phase names from the coordinator.taskState lexicon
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

// The whole current state of one ride, sent again on every change
export interface Task {
	taskId: string;
	phase: TaskPhase;
	pickup: GeoPoint;
	dropoff: GeoPoint;
	assignedTaxiId?: string;
}

export type DemoEvent =
	| { type: "snapshot"; zones: Zone[]; taxis: Taxi[] }
	| { type: "taxiMoved"; taxiId: string; position: GeoPoint }
	| { type: "task"; task: Task };
