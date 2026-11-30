// Settings of the demo map. A value that differs per machine comes from an environment variable,
// which Next.js inlines at build time (NEXT_PUBLIC_*).
// Used by: components/demo_view.tsx, components/demo_map.tsx

export interface ViewConfig {
	// Event stream of the demo runner: port and path in demo/autonomous_taxi/config/demo_config.ts
	readonly eventsUrl: string;
	// Protocol steps the map keeps; older ones are dropped
	readonly maxSteps: number;
	// Map view until the zones arrive: central San Diego, where the demo plays
	readonly initialCenter: readonly [number, number];
	readonly initialZoom: number;
	// Base map: OpenStreetMap's standard tiles need no key, only the attribution
	// (https://operations.osmfoundation.org/policies/tiles/)
	readonly tileUrl: string;
	readonly tileAttribution: string;
}

export const DEFAULT_VIEW_CONFIG: ViewConfig = {
	eventsUrl:
		process.env.NEXT_PUBLIC_DEMO_EVENTS_URL ?? "http://localhost:8787/events",
	maxSteps: 500,
	initialCenter: [32.75, -117.18],
	initialZoom: 12,
	tileUrl: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
	tileAttribution:
		'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
};
