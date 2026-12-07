import type { OsrmRoutingConfig } from "../simulation/road_routes.js";

// Settings of the demo runner (run_demo.ts) that are not part of the scenario: where the map
// follows the demo, how much history a map that connects late receives, and where the taxis'
// routes come from.
// Used by: run_demo.ts

export interface DemoConfig {
	// Port of the event stream the map follows; the view's NEXT_PUBLIC_DEMO_EVENTS_URL must match
	readonly eventsPort: number;
	// Path of the event stream; every other path answers 404
	readonly eventsPath: string;
	// Protocol steps a map that connects late receives in its first snapshot
	readonly maxStepsInSnapshot: number;
	// Wait before a choose-mode rider picks the best option, so the options stay visible
	readonly selectionDelayMs: number;
	// Wait between a taxi's looks at the task space of a task it accepted (AssignmentConfig);
	// short, so the winner starts soon on the in-memory network
	readonly accessRetryMs: number;
	// Wait between the protocol observer's attempts to follow a task space the coordinator has
	// not created yet; short, so the observer's timings stay close on the in-memory network
	readonly observerRetryMs: number;
	// On a PDS (--network): how often the participants and the observer check the spaces they
	// follow for new records (PdsGateway polls; the coordinator has its own interval)
	readonly pdsPollIntervalMs: number;
	// On a PDS: wait between attempts at a space that refuses for now (a feed space being
	// created, a task space before the assignment), for taxis and observer alike
	readonly networkRetryMs: number;
	// The observer reads the spaces on its own schedule, so its log can trail the rider; the
	// ride's report waits this long at most for the observer to log the ride's end
	readonly observedEndWaitMs: number;
	// File the demo appends the protocol log to as JSON lines (npm run demo -- --log <file>
	// overrides it); none: the log is only shown
	readonly protocolLogFile?: string;
	// The route services the taxis' rides follow the roads with (simulation/road_routes.ts), by
	// preference: the first whose access token is in the environment (.env), or that needs none.
	// Empty: straight lines. Offline, a ride falls back to straight lines after timeoutMs.
	readonly roadRouting: readonly OsrmRoutingConfig[];
	// The rider's app requests a ride only if the pickup and the dropoff each lie within this
	// many meters of a road the route service finds; else it tells the rider which point has no
	// road near it. A taxi covers the way between a stop and the road in a straight line.
	readonly maxOffRoadMeters: number;
}

export const DEFAULT_DEMO_CONFIG: DemoConfig = {
	eventsPort: 8787,
	eventsPath: "/events",
	maxStepsInSnapshot: 200,
	selectionDelayMs: 2_000,
	accessRetryMs: 250,
	observerRetryMs: 10,
	pdsPollIntervalMs: 500,
	networkRetryMs: 500,
	observedEndWaitMs: 10_000,
	roadRouting: [
		// Mapbox's Directions API, with live traffic (driving-traffic), when MAPBOX_ACCESS_TOKEN is
		// set: at most 300 requests per minute (https://docs.mapbox.com/api/navigation/directions/);
		// one every 210 ms is about 286, a margin below the limit. On a map that is not Mapbox's,
		// its terms ask for a "powered by" credit to Mapbox next to OpenStreetMap's
		// (https://docs.mapbox.com/help/dive-deeper/attribution/)
		{
			name: "Mapbox Directions",
			baseUrl: "https://api.mapbox.com",
			routePath: "directions/v5/mapbox/driving-traffic",
			accessTokenVariable: "MAPBOX_ACCESS_TOKEN",
			attribution:
				'Routes powered by <a href="https://www.mapbox.com/">Mapbox</a>',
			userAgent:
				"hivemind-taxi-demo (https://github.com/Team-06-CSE-210/at-protocol-hivemind-project)",
			minIntervalMs: 210,
			timeoutMs: 5_000,
		},
		// Without a token: FOSSGIS's public car routing, also behind openstreetmap.org's
		// directions. Its usage policy (https://routing.openstreetmap.de/about.html): at most one
		// request per second, a user agent that names the application, and credit to OSRM and
		// OpenStreetMap with a link to fix the map
		{
			name: "FOSSGIS OSRM",
			baseUrl: "https://routing.openstreetmap.de/routed-car",
			routePath: "route/v1/driving",
			attribution:
				'Routes: <a href="https://project-osrm.org/">OSRM</a> by <a href="https://routing.openstreetmap.de/about.html">FOSSGIS</a> (<a href="https://www.openstreetmap.org/fixthemap">fix the map</a>)',
			userAgent:
				"hivemind-taxi-demo (https://github.com/Team-06-CSE-210/at-protocol-hivemind-project)",
			minIntervalMs: 1_000,
			timeoutMs: 5_000,
		},
	],
	maxOffRoadMeters: 500,
};
