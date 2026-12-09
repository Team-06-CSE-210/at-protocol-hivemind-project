import { useCallback, useEffect, useState } from "react";

// Distances as the viewer reads them: kilometers or miles, the viewer's choice. Only what the page
// shows changes: the protocol, the runner and every record stay in meters.
// Used by: components/demo_view.tsx, components/ride_panel.tsx, components/operators_tab.tsx,
// components/spaces_tab.tsx, components/protocol_steps.tsx

export type DistanceUnit = "km" | "mi";

// The international mile and foot, in meters (exact by definition since 1959)
const METERS_PER_MILE = 1_609.344;
const METERS_PER_FOOT = 0.3048;
const METERS_PER_KILOMETER = 1_000;

// localStorage key of the viewer's choice
const UNIT_KEY = "hivemind-distance-unit";

// A drive's length: "30.9 km" or "19.2 mi"
export function distanceOf(meters: number, unit: DistanceUnit): string {
	return unit === "mi"
		? `${(meters / METERS_PER_MILE).toFixed(1)} mi`
		: `${(meters / METERS_PER_KILOMETER).toFixed(1)} km`;
}

// A few steps: "23 m" or "75 ft"
export function shortDistanceOf(meters: number, unit: DistanceUnit): string {
	return unit === "mi"
		? `${Math.round(meters / METERS_PER_FOOT)} ft`
		: `${Math.round(meters)} m`;
}

// A price per kilometer as a price per unit of the viewer's choice, in the same minor units
export function perUnitOf(
	perKilometerMinor: number,
	unit: DistanceUnit,
): number {
	return unit === "mi"
		? Math.round((perKilometerMinor * METERS_PER_MILE) / METERS_PER_KILOMETER)
		: perKilometerMinor;
}

// The viewer's unit: kilometers until they choose miles, kept for their next visit
export function useDistanceUnit(): [
	DistanceUnit,
	(unit: DistanceUnit) => void,
] {
	const [unit, setUnit] = useState<DistanceUnit>("km");
	useEffect(() => {
		try {
			if (window.localStorage.getItem(UNIT_KEY) === "mi") {
				setUnit("mi");
			}
		} catch {
			// No storage: kilometers
		}
	}, []);
	const choose = useCallback((chosen: DistanceUnit) => {
		setUnit(chosen);
		try {
			window.localStorage.setItem(UNIT_KEY, chosen);
		} catch {
			// Not kept; the choice still holds for this visit
		}
	}, []);
	return [unit, choose];
}
