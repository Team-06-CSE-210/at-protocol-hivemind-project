import type { Coverage, GeoPoint } from "../demo_events.js";

// Where a simulated taxi belongs while it has no ride: the zones its operator serves (the feed
// declarations' coverage). A free taxi outside them drives back in before it cruises; one
// inside cruises through turning points that keep it inside, pulled toward the zone's anchor the
// closer it gets to the border. The taxi checks whether it is still inside every
// CruiseConfig.homeCheckMs, not at every move.
//
// Edge score, flat: 1 deep inside a zone, falling linearly to 0 on its border over the last
// EDGE_MARGIN_METERS, -1 outside. Cheap: one point-in-polygon test and the distance to each edge,
// for a zone of any shape (the demo's zones are drawn by hand and not convex). Distances are
// planar around each zone's middle, which is close enough for zones of up to a hundred
// kilometres. No route request beyond the one each round makes anyway.
// Used by: simulation/taxi_behavior.ts, demo_network.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const E7 = 10_000_000;
// Meters per degree of latitude, and of longitude at the equator (WGS 84, rounded)
const METERS_PER_DEGREE = 111_320;
// Over the last this many meters to the border the edge score falls from 1 to 0
export const EDGE_MARGIN_METERS = 1_000;
// The lowest edge score a turning point may have: a margin inside the border, since the roads
// between two turning points bend
const TURN_SCORE = 0.3;
// Where the way back ends: the first point toward the anchor with this edge score
const BACK_SCORE = 0.5;
// Tries to find two turning points inside before falling back to points toward the anchor
const TURN_ATTEMPTS = 8;
// Points tried on the way from a taxi to a zone's anchor, for the way back
const BACK_STEPS = 24;
// The anchor of a polygon: the best of a grid of this many points per side over its box
const ANCHOR_GRID = 24;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Zones
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A point in meters east (x) and north (y) of a zone's middle
interface Planar {
	x: number;
	y: number;
}

// One zone: a point well inside it (its anchor), and the edge score of a point
class Zone {
	readonly anchor: GeoPoint;
	// The middle of the zone's box, which planar coordinates are measured from
	private readonly middle: GeoPoint;
	// Meters per degree of longitude at the middle's latitude
	private readonly metersPerLonDegree: number;
	// The polygon's corners; none for a circle
	private readonly corners?: Planar[];
	private readonly radiusMeters?: number;

	constructor(coverage: Coverage) {
		if (coverage.$type === "com.hivemind-network.defs#geoCircle") {
			this.middle = coverage.center;
			this.radiusMeters = coverage.radiusMeters;
		} else {
			const lats = coverage.points.map(({ latE7 }) => latE7);
			const lons = coverage.points.map(({ lonE7 }) => lonE7);
			this.middle = {
				latE7: Math.round((Math.min(...lats) + Math.max(...lats)) / 2),
				lonE7: Math.round((Math.min(...lons) + Math.max(...lons)) / 2),
			};
		}
		this.metersPerLonDegree =
			METERS_PER_DEGREE * Math.cos((this.middle.latE7 / E7) * (Math.PI / 180));
		if (coverage.$type === "com.hivemind-network.defs#geoPolygon") {
			this.corners = coverage.points.map((point) => this.planarOf(point));
		}
		this.anchor = this.findAnchor();
	}

	// 1 deep inside, falling to 0 on the border over EDGE_MARGIN_METERS, -1 outside
	scoreOf(point: GeoPoint): number {
		const depth = this.depthOf(this.planarOf(point));
		return depth < 0 ? -1 : Math.min(1, depth / EDGE_MARGIN_METERS);
	}

	// Meters from the point to the border; negative outside
	depthOf({ x, y }: Planar): number {
		if (this.radiusMeters !== undefined) {
			return this.radiusMeters - Math.hypot(x, y);
		}
		const corners = this.corners ?? [];
		let inside = false;
		let nearest = Number.POSITIVE_INFINITY;
		for (let i = 0, j = corners.length - 1; i < corners.length; j = i++) {
			const a = corners[i];
			const b = corners[j];
			if (
				a.y > y !== b.y > y &&
				x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x
			) {
				inside = !inside;
			}
			nearest = Math.min(nearest, distanceToSegment({ x, y }, a, b));
		}
		return inside ? nearest : -nearest;
	}

	// Meters from the point to the zone, from outside: 0 inside
	distanceFrom(point: GeoPoint): number {
		return Math.max(0, -this.depthOf(this.planarOf(point)));
	}

	planarOf(point: GeoPoint): Planar {
		return {
			x: ((point.lonE7 - this.middle.lonE7) / E7) * this.metersPerLonDegree,
			y: ((point.latE7 - this.middle.latE7) / E7) * METERS_PER_DEGREE,
		};
	}

	private geoOf({ x, y }: Planar): GeoPoint {
		return {
			latE7: Math.round(this.middle.latE7 + (y / METERS_PER_DEGREE) * E7),
			lonE7: Math.round(this.middle.lonE7 + (x / this.metersPerLonDegree) * E7),
		};
	}

	// The circle's centre; for a polygon the point of a grid over its box that lies farthest from
	// the border, so the anchor is inside also where the polygon is not convex
	private findAnchor(): GeoPoint {
		const corners = this.corners;
		if (corners === undefined) {
			return { ...this.middle };
		}
		const xs = corners.map(({ x }) => x);
		const ys = corners.map(({ y }) => y);
		const minX = Math.min(...xs);
		const maxX = Math.max(...xs);
		const minY = Math.min(...ys);
		const maxY = Math.max(...ys);
		let best: Planar = { x: 0, y: 0 };
		let bestDepth = Number.NEGATIVE_INFINITY;
		for (let i = 0; i <= ANCHOR_GRID; i++) {
			for (let j = 0; j <= ANCHOR_GRID; j++) {
				const candidate = {
					x: minX + ((maxX - minX) * i) / ANCHOR_GRID,
					y: minY + ((maxY - minY) * j) / ANCHOR_GRID,
				};
				const depth = this.depthOf(candidate);
				if (depth > bestDepth) {
					best = candidate;
					bestDepth = depth;
				}
			}
		}
		return this.geoOf(best);
	}
}

// Meters from a point to the segment between a and b
function distanceToSegment(p: Planar, a: Planar, b: Planar): number {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const lengthSquared = dx * dx + dy * dy;
	const along =
		lengthSquared === 0
			? 0
			: Math.max(
					0,
					Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSquared),
				);
	return Math.hypot(p.x - (a.x + along * dx), p.y - (a.y + along * dy));
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Home area
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export class HomeArea {
	private readonly zones: Zone[];

	// The coverages of the zones the taxi serves; at least one
	constructor(coverages: readonly Coverage[]) {
		if (coverages.length === 0) {
			throw new Error("A home area needs at least one zone");
		}
		this.zones = coverages.map((coverage) => new Zone(coverage));
	}

	// The highest edge score over the zones: 1 deep inside one of them, -1 outside all
	edgeScore(point: GeoPoint): number {
		return Math.max(...this.zones.map((zone) => zone.scoreOf(point)));
	}

	// Inside one of the zones, or on its border
	contains(point: GeoPoint): boolean {
		return this.edgeScore(point) >= 0;
	}

	// Where a taxi outside drives back to: on the way to the anchor of the zone it is nearest to,
	// the first point with BACK_SCORE, so it ends well inside without crossing the whole zone
	wayBack(from: GeoPoint): GeoPoint {
		const zone = this.nearestZone(from);
		const { anchor } = zone;
		for (let step = 1; step <= BACK_STEPS; step++) {
			const share = step / BACK_STEPS;
			const point = {
				latE7: Math.round(from.latE7 + (anchor.latE7 - from.latE7) * share),
				lonE7: Math.round(from.lonE7 + (anchor.lonE7 - from.lonE7) * share),
			};
			if (zone.scoreOf(point) >= BACK_SCORE) {
				return point;
			}
		}
		return { ...anchor };
	}

	// Two turning points for a round from where the taxi stands, radiusMeters away. Deep inside
	// (edge score 1), in any direction, 120 degrees apart; nearer the border, leaning more and
	// more toward the zone's anchor and closer together. A pair is taken only if both points have
	// an edge score of at least TURN_SCORE; after TURN_ATTEMPTS, two points toward the anchor.
	// random: [0, 1)
	turningPoints(
		from: GeoPoint,
		radiusMeters: number,
		random: () => number = Math.random,
	): [GeoPoint, GeoPoint] {
		const home = this.homeOf(from);
		const pull = 1 - Math.max(0, home.scoreOf(from));
		const toAnchor = bearingFrom(home, from, home.anchor);
		// All around without a pull; within 45 degrees either side of the anchor at full pull
		const spread = Math.PI * (1 - pull) + (Math.PI / 4) * pull;
		const apart = ((2 * Math.PI) / 3) * (1 - pull) + (Math.PI / 3) * pull;
		for (let attempt = 0; attempt < TURN_ATTEMPTS; attempt++) {
			const bearing = toAnchor + (random() * 2 - 1) * spread;
			const side = random() < 0.5 ? -1 : 1;
			const first = pointAt(from, radiusMeters, bearing);
			const second = pointAt(from, radiusMeters, bearing + side * apart);
			if (
				this.edgeScore(first) >= TURN_SCORE &&
				this.edgeScore(second) >= TURN_SCORE
			) {
				return [first, second];
			}
		}
		// A zone small for the radius, or a taxi at an odd corner: halfway to the anchor, and the
		// anchor
		const halfway = {
			latE7: Math.round((from.latE7 + home.anchor.latE7) / 2),
			lonE7: Math.round((from.lonE7 + home.anchor.lonE7) / 2),
		};
		return [halfway, { ...home.anchor }];
	}

	// The zone the point lies deepest in (highest edge score); outside all, the nearest
	private homeOf(point: GeoPoint): Zone {
		let best = this.zones[0];
		let bestScore = best.scoreOf(point);
		for (const zone of this.zones.slice(1)) {
			const score = zone.scoreOf(point);
			if (score > bestScore) {
				best = zone;
				bestScore = score;
			}
		}
		return bestScore < 0 ? this.nearestZone(point) : best;
	}

	// The zone whose border is nearest the point (0 for one the point lies in)
	private nearestZone(point: GeoPoint): Zone {
		let best = this.zones[0];
		let bestDistance = best.distanceFrom(point);
		for (const zone of this.zones.slice(1)) {
			const distance = zone.distanceFrom(point);
			if (distance < bestDistance) {
				best = zone;
				bestDistance = distance;
			}
		}
		return best;
	}
}

// Bearing from one point to another in the zone's plane, in radians clockwise from north
function bearingFrom(zone: Zone, from: GeoPoint, to: GeoPoint): number {
	const a = zone.planarOf(from);
	const b = zone.planarOf(to);
	return Math.atan2(b.x - a.x, b.y - a.y);
}

// The point the given meters from another, in the direction of the bearing (radians, 0 north)
export function pointAt(
	from: GeoPoint,
	meters: number,
	bearing: number,
): GeoPoint {
	const latitude = (from.latE7 / E7) * (Math.PI / 180);
	return {
		latE7: Math.round(
			from.latE7 + ((meters * Math.cos(bearing)) / METERS_PER_DEGREE) * E7,
		),
		lonE7: Math.round(
			from.lonE7 +
				((meters * Math.sin(bearing)) /
					(METERS_PER_DEGREE * Math.cos(latitude))) *
					E7,
		),
	};
}
