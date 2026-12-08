import type { GeoPoint } from "../../demo/autonomous_taxi/demo_events.js";
import {
	type NO_ROAD,
	type RoadRoute,
	type RoadRouter,
	straightLineDistance,
} from "../../demo/autonomous_taxi/simulation/road_routes.js";

// A stand-in route service for the load test (load_driver.ts): it answers at once with a way along
// the straight line, so taxis cruise and offers are priced without internet and without a route
// service's rate limit, and the measurements show the protocol's cost, not the route service's.
// Used by: scripts/load/load_driver.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A road point every this many meters on the stand-in's ways, about what OSRM returns in a city
const ROUTE_POINT_SPACING_METERS = 40;
// The stand-in's road speed, meters per second
const ROUTE_SPEED_METERS_PER_SECOND = 11;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Stand-in route service
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Answers like a route service of one's own: at once, along the straight line with a road point
// every 40 m, at 11 m/s. Counts the requests. Unmetered, the taxis treat it as one's own too and
// price every offer along it at once (ADR-023); else they estimate first, as with a service that
// limits its requests
export class StandInRouter implements RoadRouter {
	requests = 0;

	// Keep whether the taxis may ask without rationing
	constructor(readonly unmetered = false) {}

	async route(stops: GeoPoint[]): Promise<RoadRoute[] | typeof NO_ROAD> {
		this.requests++;
		return stops.slice(1).map((stop, index) => roadLike(stops[index], stop));
	}
}

function roadLike(from: GeoPoint, to: GeoPoint): RoadRoute {
	const meters = straightLineDistance(from, to);
	const pieces = Math.max(3, Math.ceil(meters / ROUTE_POINT_SPACING_METERS));
	const points: GeoPoint[] = [];
	const secondsAt: number[] = [];
	const metersAt: number[] = [];
	for (let index = 0; index <= pieces; index++) {
		const share = index / pieces;
		points.push({
			latE7: Math.round(from.latE7 + (to.latE7 - from.latE7) * share),
			lonE7: Math.round(from.lonE7 + (to.lonE7 - from.lonE7) * share),
		});
		metersAt.push(meters * share);
		secondsAt.push((meters * share) / ROUTE_SPEED_METERS_PER_SECOND);
	}
	return {
		points,
		secondsAt,
		metersAt,
		onRoads: true,
		startToRoadMeters: 0,
		roadToEndMeters: 0,
	};
}
