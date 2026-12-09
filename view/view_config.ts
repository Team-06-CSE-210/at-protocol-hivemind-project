// Settings of the demo page. A value that differs per machine comes from an environment variable,
// which Next.js inlines at build time (NEXT_PUBLIC_*).
// Used by: components/demo_view.tsx, components/demo_map.tsx, library/demo_commands.ts,
// library/session.ts

export interface ViewConfig {
	// Event stream of the demo runner: port and path in demo/autonomous_taxi/config/demo_config.ts
	readonly eventsUrl: string;
	// Where the page posts its commands: the runner's commandPath, on the same port
	readonly commandUrl: string;
	// Where the page signs in and out: the runner's sessionPath (user_sessions.ts)
	readonly sessionUrl: string;
	// How long the page waits before it looks again at a runner it could not reach, in ms
	readonly reconnectMs: number;
	// Protocol steps the page keeps; older ones are dropped
	readonly maxSteps: number;
	// Ranked options the rider app shows in choose mode; the coordinator ranks up to 50
	readonly shownOptions: number;
	// Map view until the zones arrive: central San Diego, where the demo plays
	readonly initialCenter: readonly [number, number];
	readonly initialZoom: number;
	// Base map: OpenStreetMap's standard tiles need no key, only the attribution
	// (https://operations.osmfoundation.org/policies/tiles/)
	readonly tileUrl: string;
	readonly tileAttribution: string;
	// Base map by night: Esri's Dark Gray Canvas, a base layer and its labels on top; no key,
	// with Esri's credit. Its tiles end at nightMaxNativeZoom; closer in, Leaflet enlarges them
	readonly nightTileUrl: string;
	readonly nightLabelsUrl: string;
	readonly nightTileAttribution: string;
	readonly nightMaxNativeZoom: number;
	// Zoom the map flies to at least when a taxi is pointed out from the Operators tab
	readonly taxiFocusZoom: number;
	// The same for the pickup or the destination picked in the Ride tab: close enough for streets
	readonly placeFocusZoom: number;
	// How long a taxi that was pointed out stays ringed on the map, in milliseconds
	readonly taxiFocusMs: number;
	// Space around the zones when the map zooms to them, in pixels
	readonly fitPaddingPixels: number;
	// A zone larger than this many square meters (a county, not a city) is left out of the first
	// view, which would zoom out too far for the streets
	readonly maxFitAreaSquareMeters: number;
	// The Feeds tab's slider for a feed's answer window, in milliseconds: a part of what the
	// runner takes (DemoConfig.commandLimits), fine enough to set by hand. holdMs: how long the
	// slider keeps showing the value let go, until the runner's own arrives
	readonly answerWindowSlider: {
		minMs: number;
		maxMs: number;
		stepMs: number;
		holdMs: number;
	};
	// Height of the protocol inspector at the bottom, in pixels: at first, and its limits
	readonly inspectorHeight: { initial: number; min: number; maxShare: number };
	// Assignment rounds the Info tab's monitor shows, the newest; the runner keeps as many
	// (DemoConfig.monitor.steps)
	readonly monitorRounds: number;
}

// The demo runner, through the page's own origin (next.config.ts, rewrites); set
// NEXT_PUBLIC_DEMO_RUNNER_URL to reach it directly instead
const RUNNER_URL = process.env.NEXT_PUBLIC_DEMO_RUNNER_URL ?? "/runner";

export const DEFAULT_VIEW_CONFIG: ViewConfig = {
	eventsUrl: `${RUNNER_URL}/events`,
	commandUrl: `${RUNNER_URL}/command`,
	sessionUrl: `${RUNNER_URL}/session`,
	reconnectMs: 3_000,
	maxSteps: 1000,
	shownOptions: 3,
	initialCenter: [32.75, -117.18],
	initialZoom: 12,
	tileUrl: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
	tileAttribution:
		'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
	nightTileUrl:
		"https://services.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
	nightLabelsUrl:
		"https://services.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
	nightTileAttribution:
		'Tiles &copy; <a href="https://www.esri.com/">Esri</a> &mdash; Esri, HERE, Garmin, &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
	nightMaxNativeZoom: 16,
	taxiFocusZoom: 14,
	placeFocusZoom: 16,
	taxiFocusMs: 6_000,
	fitPaddingPixels: 40,
	maxFitAreaSquareMeters: 400_000_000,
	answerWindowSlider: { minMs: 500, maxMs: 30_000, stepMs: 500, holdMs: 600 },
	// maxShare: at most this share of the window's height (70 %)
	inspectorHeight: { initial: 250, min: 120, maxShare: 0.7 },
	monitorRounds: 25,
};
