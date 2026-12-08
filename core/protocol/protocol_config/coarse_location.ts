import type { GeoPoint } from "../interfaces/internal/types.js";

// Positions as others see them: rounded to a grid of about 500 m, and the distance between two
// of them. Dispatches show agents a coarsened request (task type modules' coarsen), and agents
// report a coarsened position in their status (agent.status, ADR-017), which the coordinator's
// pre-filter compares with a request's places.
// Used by: type_definition/task_types/taxi_ride.ts, hivemind_sdk/agent_status.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Grid: 0.005 degrees = 50,000 degE7, about 556 m of latitude
const COARSE_GRID_DEG_E7 = 50_000;

// On the WGS 84 ellipsoid a degree of longitude is at most 111,320 m (equator) and a degree of
// latitude at most 111,694 m (poles), so half a cell is at most 278.3 m by 279.2 m. Rounding moves
// a point by at most sqrt(278.3^2 + 279.2^2) ~ 394 m; 400 m always covers it.
export const COARSE_UNCERTAINTY_METERS = 400;

// Mean Earth radius (IUGG), as services/routing_service/geometry.ts uses it
const EARTH_RADIUS_METERS = 6_371_008.8;
const RADIANS_PER_DEG_E7 = Math.PI / 180 / 1e7;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Coarsening
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The point rounded to the grid, its uncertainty grown by what rounding may move it
export function coarsenPoint(point: GeoPoint): GeoPoint {
	return {
		latE7: Math.round(point.latE7 / COARSE_GRID_DEG_E7) * COARSE_GRID_DEG_E7,
		lonE7: Math.round(point.lonE7 / COARSE_GRID_DEG_E7) * COARSE_GRID_DEG_E7,
		uncertaintyMeters:
			(point.uncertaintyMeters ?? 0) + COARSE_UNCERTAINTY_METERS,
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Distance
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Great-circle distance between two points (haversine), ignoring their uncertainty
export function distanceMeters(from: GeoPoint, to: GeoPoint): number {
	const deltaLat = (to.latE7 - from.latE7) * RADIANS_PER_DEG_E7;
	const deltaLon = (to.lonE7 - from.lonE7) * RADIANS_PER_DEG_E7;
	const halfChord =
		Math.sin(deltaLat / 2) ** 2 +
		Math.cos(from.latE7 * RADIANS_PER_DEG_E7) *
			Math.cos(to.latE7 * RADIANS_PER_DEG_E7) *
			Math.sin(deltaLon / 2) ** 2;
	return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(Math.min(1, halfChord)));
}
