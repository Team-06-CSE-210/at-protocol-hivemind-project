import type { CommandLimits } from "../demo_events.js";
import type { PlaceNamesConfig } from "../place_names.js";
import type { MonitorConfig } from "../request_monitor.js";
import type { RideFeeConfig } from "../ride_fees.js";
import type { OsrmRoutingConfig } from "../simulation/road_routes.js";
import type { UsersConfig } from "../user_sessions.js";
import type { OperatorShade } from "../zone_colors.js";

// The names of the demo's sizes (DemoConfig.sizes)
export type DemoSize = "default" | "medium" | "large";

// Settings of the demo runner (run_demo.ts) that are not part of the scenario: where the map
// follows the demo, how much history a map that connects late receives, what the page's commands
// may ask for, where the taxis' routes and the addresses come from, and the shades of the taxis.
// Used by: run_demo.ts, event_stream.ts, rider_app.ts

export interface DemoConfig {
	// Port of the event stream the page follows; the view's DEMO_RUNNER_URL must match
	readonly eventsPort: number;
	// Path of the event stream
	readonly eventsPath: string;
	// Path the page posts its commands to (demo_events.ts, DemoCommand), on the same port
	readonly commandPath: string;
	// Path of the session: GET who is signed in, POST to sign in, DELETE to sign out
	// (user_sessions.ts); every other path answers 404
	readonly sessionPath: string;
	// Path that says whether the demo is set up: 200 once people can sign in and ride, 503 while
	// the runner still starts. A deploy waits for it (deploy/ci_deploy.sh); needs no session
	readonly readyPath: string;
	// On a PDS: how long the runner waits for the PDS to answer before it gives up, and how often
	// it asks. A PDS that starts at the same time as the runner, as in a deploy, needs a moment
	readonly pdsWait: { readonly limitMs: number; readonly retryMs: number };
	// Name of the cookie that holds a session's token
	readonly sessionCookie: string;
	// A command is a few hundred bytes; one longer than this many bytes is refused with 413
	readonly maxCommandBytes: number;
	// Origins of pages that may follow the events and post commands from another origin (CORS),
	// for a page that reaches the runner directly (NEXT_PUBLIC_DEMO_RUNNER_URL). The page's own
	// /runner proxy is the same origin and needs none. Every page signs in (user_sessions.ts)
	readonly allowedOrigins: readonly string[];
	// The people signed in, each with a rider of their own (user_sessions.ts)
	readonly users: UsersConfig;
	// With this many people present or more, the crowd stops asking, the free taxis park in their
	// zones (they keep cruising with a route service of the deployment's own, parksWhenShared),
	// the time scale goes to sharedTimeScale at the next round, and the settings everyone
	// shares (answer windows, allowlist, payments, time scale) are locked; with fewer, all comes
	// back. Changes of who is present settle for presenceSettleMs first
	readonly sharedFrom: number;
	readonly sharedTimeScale: number;
	// What operators pay Hivemind in the demo: a share of every completed ride's fare
	// (ride_fees.ts)
	readonly rideFee: RideFeeConfig;
	// The requests' outcomes per assignment round, for the page's Info tab (request_monitor.ts)
	readonly monitor: MonitorConfig;
	readonly presenceSettleMs: number;
	// How often the other people's riders on the map are brought up to date, at most
	readonly ridersSyncMs: number;
	// What the page's commands may ask for; the runner refuses a command outside them, and the
	// page receives them in its snapshot
	readonly commandLimits: CommandLimits;
	// Protocol steps a page that connects late receives in its first snapshot
	readonly maxStepsInSnapshot: number;
	// Real milliseconds the taxis' moves are gathered for before they go out to the pages as one
	// event
	readonly moveBatchMs: number;
	// The crowd of riders besides the page's (crowd.ts, run_demo.ts --crowd): the mean real
	// milliseconds a rider pauses between rides at the fleet's time scale, the same simulated time
	// at any other
	readonly crowdPauseMs: number;
	// The demo's sizes a server picks by name (HIVEMIND_DEMO_SIZE in deploy/demo.env): taxis in
	// all, and riders in the crowd
	readonly sizes: Readonly<Record<DemoSize, { taxis: number; crowd: number }>>;
	// Coordinator tasks the runner keeps for a page that connects late: the latest ones, so a
	// demo that runs for days does not keep every ride
	readonly maxTasksInSnapshot: number;
	// Tasks of the people's riders the runner remembers the owner of, the newest
	readonly maxTasksRemembered: number;
	// Headless, choose mode: wait before the rider picks the best option, as a rider would look
	readonly selectionDelayMs: number;
	// The coordinator's assignment rounds (ADR-012): every this many real milliseconds, at the
	// multiples of it since 1970. In memory the demo's coordinator runs with it; on a PDS the
	// demo takes the coordinator's tasks.assignmentIntervalMs from the deployment config instead. A
	// new time scale takes effect at the next round, so the offers of one round all count in the
	// same simulated seconds
	readonly assignmentIntervalMs: number;
	// In memory: wait before a taxi tries again a task space it could not reach
	// (AssignmentConfig); a refusal is final (ADR-016)
	readonly accessRetryMs: number;
	// Wait between the protocol observer's attempts to follow a task space the coordinator has
	// not created yet; short, so the observer's timings stay close on the in-memory network
	readonly observerRetryMs: number;
	// On a PDS (--network), with push (ADR-016): port of the endpoint the PDS notifies of changes
	// in the spaces the demo's accounts follow (0: any free one). On a deployment the runner is
	// told the URL the PDS reaches it at (run_demo.ts --space-notify-url); the local PDS reaches
	// localhost
	readonly spaceNotifyPort: number;
	// With push: every this many ms each followed space is listed again, in case a notification
	// was lost
	readonly spaceResyncIntervalMs: number;
	// On a PDS without push: how often the participants and the observer check the spaces they
	// follow for new records (PdsGateway polls; the coordinator has its own interval). Every
	// participant polls every space it follows, so the PDS's load grows with the fleet: at 500 ms
	// the 17 accounts of the current scenario kept the demo PDS at full CPU
	readonly pdsPollIntervalMs: number;
	// On a PDS: wait between attempts at a space that refuses for now (a feed space being
	// created) or could not be reached, for taxis and observer alike
	readonly networkRetryMs: number;
	// The observer reads the spaces on its own schedule, so its log can trail the rider; the
	// ride's report waits this long at most for the observer to log the ride's end
	readonly observedEndWaitMs: number;
	// File the demo appends the protocol log to as JSON lines (npm run demo -- --log <file>
	// overrides it); none: the log is only shown
	readonly protocolLogFile?: string;
	// The route services the taxis' rides follow the roads with (simulation/road_routes.ts), by
	// preference: the first whose base URL or access token is in the environment (.env), or that
	// needs neither. Empty: straight lines. Offline, a ride falls back to straight lines after
	// timeoutMs.
	readonly roadRouting: readonly OsrmRoutingConfig[];
	// The rider's app requests a ride only if the pickup and the dropoff each lie within this
	// many meters of a road the route service finds; else it tells the rider which point has no
	// road near it. A taxi covers the way between a stop and the road in a straight line.
	readonly maxOffRoadMeters: number;
	// A pickup or dropoff at least this many meters from the road (in a building, a park) is
	// moved to the roadside: the rider's app requests the ride from the point where the route
	// service meets the road, so the taxi stops there and its course does not cross the block.
	// Closer than this, the place is the kerb already
	readonly roadsideMinMeters: number;
	// Where the addresses near the rider's places come from (place_names.ts)
	readonly placeNames: PlaceNamesConfig;
	// The taxis on the map take their zone's colour (scenario.json), in a shade per operator
	// that serves the zone, in the scenario's order: the first operator gets the first shade, and
	// the shades go round if there are more operators (zone_colors.ts)
	readonly operatorShades: readonly OperatorShade[];
}

export const DEFAULT_DEMO_CONFIG: DemoConfig = {
	eventsPort: 8787,
	eventsPath: "/events",
	commandPath: "/command",
	sessionPath: "/session",
	readyPath: "/ready",
	pdsWait: { limitMs: 180_000, retryMs: 2_000 },
	sessionCookie: "hivemind_session",
	maxCommandBytes: 16_384,
	// The page's dev server (view/, next dev)
	allowedOrigins: ["http://localhost:3000"],
	users: {
		maxUsers: 150,
		maxNameLength: 20,
		idleMs: 15 * 60_000,
		sweepMs: 60_000,
		pageGoneMs: 15_000,
		refusalDelayMs: 1_000,
	},
	sharedFrom: 2,
	sharedTimeScale: 5,
	rideFee: { percent: 2, currency: "USD" },
	// 25 rounds: four minutes of real time at the fleet's speed. Three searches, as the
	// coordinator's tasks.searchBatches
	monitor: { steps: 25, searches: 3, stepMs: 10_000, sendDelayMs: 500 },
	presenceSettleMs: 5_000,
	ridersSyncMs: 5_000,
	commandLimits: {
		// What feed.declaration#answerWindowMs allows: 50 ms to 10 min
		answerWindowMs: { min: 50, max: 600_000 },
		// From real time to twenty times as fast: every wait keeps its simulated length, so the
		// load on the network grows with the speed (simulation/time_scale.ts)
		timeScale: { min: 1, max: 20 },
		// The ride lexicon asks for at least 1 passenger (mobility/ride.json); up to the largest
		// vehicle of the fleet (taxi_fleet.json), so a request the page makes can find a taxi
		passengers: { min: 1, max: 8 },
	},
	maxStepsInSnapshot: 500,
	moveBatchMs: 250,
	crowdPauseMs: 60_000,
	sizes: {
		default: { taxis: 30, crowd: 5 },
		medium: { taxis: 100, crowd: 20 },
		large: { taxis: 200, crowd: 40 },
	},
	maxTasksInSnapshot: 50,
	maxTasksRemembered: 10_000,
	selectionDelayMs: 2_000,
	// The coordinator's default (core/coordinator/config/tasks_config.ts)
	assignmentIntervalMs: 10_000,
	accessRetryMs: 250,
	observerRetryMs: 10,
	spaceNotifyPort: 8_788,
	spaceResyncIntervalMs: 60_000,
	pdsPollIntervalMs: 1_000,
	networkRetryMs: 500,
	observedEndWaitMs: 10_000,
	roadRouting: [
		// Mapbox's Directions API, with live traffic (driving-traffic), when MAPBOX_ACCESS_TOKEN is
		// set: at most 300 requests per minute (https://docs.mapbox.com/api/navigation/directions/);
		// one every 210 ms is about 286, a margin below the limit. On a map that is not Mapbox's,
		// its terms ask for a "powered by" credit to Mapbox next to OpenStreetMap's
		// (https://docs.mapbox.com/help/dive-deeper/attribution/)
		// One's own OSRM, where HIVEMIND_OSRM_URL names it (deploy/_deploy.md, Routes of our own;
		// ADR-023): no rate limit and no bill, so the taxis price every offer along the roads
		{
			name: "Self-hosted OSRM",
			baseUrl: "",
			baseUrlVariable: "HIVEMIND_OSRM_URL",
			routePath: "route/v1/driving",
			attribution:
				'Routes: <a href="https://project-osrm.org/">OSRM</a>, data © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
			userAgent:
				"hivemind-taxi-demo (https://github.com/Team-06-CSE-210/at-protocol-hivemind-project)",
			minIntervalMs: 0,
			maxConcurrent: 32,
			unmetered: true,
			retries: 1,
			timeoutMs: 2_000,
		},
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
	roadsideMinMeters: 15,
	placeNames: {
		// The token the routes use
		accessTokenVariable: "MAPBOX_ACCESS_TOKEN",
		// Nominatim's usage policy (https://operations.osmfoundation.org/policies/nominatim/): at
		// most one request per second, and a user agent that names the application
		nominatimIntervalMs: 1_000,
		userAgent:
			"hivemind-taxi-demo (https://github.com/Team-06-CSE-210/at-protocol-hivemind-project)",
		timeoutMs: 4_000,
	},
	// The zone's own colour, then a hue a little to either side, lighter or darker, then only
	// much lighter or darker: apart enough to tell the operators of one zone, close enough to
	// stay the zone's (a wider turn makes red magenta, the request's colour, or violet blue)
	operatorShades: [
		{ hueDegrees: 0, lightnessPercent: 0 },
		{ hueDegrees: 10, lightnessPercent: 14 },
		{ hueDegrees: -10, lightnessPercent: -14 },
		{ hueDegrees: 0, lightnessPercent: 26 },
		{ hueDegrees: 0, lightnessPercent: -24 },
	],
};
