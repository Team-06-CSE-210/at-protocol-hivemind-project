import type { GeoPoint } from "../../demo/autonomous_taxi/demo_events";

// Points as the protocol carries them (com.hivemind-network.defs#geoPoint), for the page: in
// degrees, as text, and the distance between two of them.
// Used by: components/demo_map.tsx, components/ride_panel.tsx, components/operators_tab.tsx

// Coordinates are degrees times 10^7
export const E7 = 10_000_000;

// Meters per degree of latitude: the Earth's equatorial circumference, 40,075 km (WGS 84),
// over 360 degrees
export const METERS_PER_DEGREE = 111_320;

// A point as a viewer reads it: "32.7476, -117.1641"
export function coordinatesOf({ latE7, lonE7 }: GeoPoint): string {
	return `${(latE7 / E7).toFixed(4)}, ${(lonE7 / E7).toFixed(4)}`;
}

// Meters between two points close to each other, on a flat map scaled by the latitude
export function metersBetween(a: GeoPoint, b: GeoPoint): number {
	const north = ((a.latE7 - b.latE7) / E7) * METERS_PER_DEGREE;
	const east =
		((a.lonE7 - b.lonE7) / E7) *
		METERS_PER_DEGREE *
		Math.cos((a.latE7 / E7) * (Math.PI / 180));
	return Math.hypot(north, east);
}
