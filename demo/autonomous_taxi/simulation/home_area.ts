import type { Coverage, GeoPoint } from "../demo_events.js";

// Where a simulated taxi belongs while it has no ride: the zones its operator serves (the feed
// declarations' coverage). A free taxi outside them drives back in before it cruises; one
// inside cruises through turning points that keep it inside, pulled toward the centre the
// closer it gets to the border.
//
// Cheap on purpose: an edge score per zone, from a distance or a few edge crossings, and a
// handful of tries per round. No route request beyond the one each round makes anyway.
//
// Edge score: 0 at a zone's centre, 1 on its border, above 1 outside, measured along the ray
// from the centre through the point. For a polygon the centre is the mean of its corners, so
// the score is exact for polygons that are star-shaped around it (every convex one); San Diego's
// county polygon is one. Distances are planar around each zone's centre, which is close enough
// for zones of up to a hundred kilometres.
// Used by: simulation/taxi_behavior.ts, demo_network.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const E7 = 10_000_000;
// Meters per degree of latitude, and of longitude at the equator (WGS 84, rounded)
const METERS_PER_DEGREE = 111_320;
// Below this edge score a taxi cruises in every direction; from it to the border, the turning
// points lean more and more toward the centre
const FREE_SCORE = 0.5;
// The highest edge score a turning point may have: a margin inside the border, since the roads
// between two turning points bend
const TURN_SCORE = 0.85;
// Where the way back ends: this far out from the centre, measured as an edge score
const BACK_SCORE = 0.6;
// Tries to find two turning points inside before falling back to points toward the centre
const TURN_ATTEMPTS = 8;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Zones
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A point in meters east (x) and north (y) of a zone's centre
interface Planar {
	x: number;
	y: number;
}

// One zone: its centre, and the edge score of a point
class Zone {
	readonly centre: GeoPoint;
	// Meters per degree of longitude at the centre's latitude
	private readonly metersPerLonDegree: number;
	// The polygon's corners around the centre; none for a circle
	private readonly corners?: Planar[];
	private readonly radiusMeters?: number;

	// A circle, or a polygon around the mean of its corners
	constructor(coverage: Coverage) {
		if (coverage.$type === "com.hivemind-network.defs#geoCircle") {
			this.centre = coverage.center;
			this.radiusMeters = coverage.radiusMeters;
		} else {
			const { points } = coverage;
			this.centre = {
				latE7: Math.round(
					points.reduce((sum, { latE7 }) => sum + latE7, 0) / points.length,
				),
				lonE7: Math.round(
					points.reduce((sum, { lonE7 }) => sum + lonE7, 0) / points.length,
				),
			};
		}
		this.metersPerLonDegree =
			METERS_PER_DEGREE * Math.cos((this.centre.latE7 / E7) * (Math.PI / 180));
		if (coverage.$type === "com.hivemind-network.defs#geoPolygon") {
			this.corners = coverage.points.map((point) => this.planarOf(point));
		}
	}

	// 0 at the centre, 1 on the border, above 1 outside
	scoreOf(point: GeoPoint): number {
		const { x, y } = this.planarOf(point);
		const distance = Math.hypot(x, y);
		if (distance === 0) {
			return 0;
		}
		if (this.radiusMeters !== undefined) {
			return distance / this.radiusMeters;
		}
		const toBorder = this.borderAlong(x / distance, y / distance);
		return toBorder === undefined
			? Number.POSITIVE_INFINITY
			: distance / toBorder;
	}

	// The point on the ray from the centre through the given point with the given edge score
	pointAtScore(through: GeoPoint, score: number): GeoPoint {
		const current = this.scoreOf(through);
		if (current === 0) {
			return { ...this.centre };
		}
		const share = score / current;
		return {
			latE7: Math.round(
				this.centre.latE7 + (through.latE7 - this.centre.latE7) * share,
			),
			lonE7: Math.round(
				this.centre.lonE7 + (through.lonE7 - this.centre.lonE7) * share,
			),
		};
	}

	// Bearing from the point to the centre, in radians clockwise from north
	bearingToCentre(from: GeoPoint): number {
		const { x, y } = this.planarOf(from);
		return Math.atan2(-x, -y);
	}

	// Meters from the centre to the polygon's border along a unit direction; the nearest edge
	// that the ray crosses
	private borderAlong(dx: number, dy: number): number | undefined {
		const corners = this.corners ?? [];
		let nearest: number | undefined;
		for (let index = 0; index < corners.length; index++) {
			const a = corners[index];
			const b = corners[(index + 1) % corners.length];
			const ex = b.x - a.x;
			const ey = b.y - a.y;
			// Solve centre + t·d = a + s·e for t (along the ray) and s (along the edge)
			const denominator = dx * ey - dy * ex;
			if (denominator === 0) {
				continue;
			}
			const t = (a.x * ey - a.y * ex) / denominator;
			const s = (a.x * dy - a.y * dx) / denominator;
			if (t > 0 && s >= 0 && s <= 1 && (nearest === undefined || t < nearest)) {
				nearest = t;
			}
		}
		return nearest;
	}

	private planarOf(point: GeoPoint): Planar {
		return {
			x: ((point.lonE7 - this.centre.lonE7) / E7) * this.metersPerLonDegree,
			y: ((point.latE7 - this.centre.latE7) / E7) * METERS_PER_DEGREE,
		};
	}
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

	// The lowest edge score over the zones: how close the point is to leaving the area
	edgeScore(point: GeoPoint): number {
		return Math.min(...this.zones.map((zone) => zone.scoreOf(point)));
	}

	// Inside one of the zones, or on its border
	contains(point: GeoPoint): boolean {
		return this.edgeScore(point) <= 1;
	}

	// Where a taxi outside drives back to: toward the centre of the zone it is closest to
	// leaving least, to a point well inside
	wayBack(from: GeoPoint): GeoPoint {
		return this.homeOf(from).pointAtScore(from, BACK_SCORE);
	}

	// Two turning points for a round from where the taxi stands, radiusMeters away. Deep inside,
	// in any direction, 120 degrees apart; from FREE_SCORE out to the border, leaning more and
	// more toward the centre and closer together. A pair is taken only if both points lie well
	// inside (TURN_SCORE); after TURN_ATTEMPTS, two points toward the centre. random: [0, 1)
	turningPoints(
		from: GeoPoint,
		radiusMeters: number,
		random: () => number = Math.random,
	): [GeoPoint, GeoPoint] {
		const home = this.homeOf(from);
		const pull = Math.min(
			1,
			Math.max(0, (home.scoreOf(from) - FREE_SCORE) / (1 - FREE_SCORE)),
		);
		const toCentre = home.bearingToCentre(from);
		// All around without a pull; within 45 degrees either side of the centre at full pull
		const spread = Math.PI * (1 - pull) + (Math.PI / 4) * pull;
		const apart = ((2 * Math.PI) / 3) * (1 - pull) + (Math.PI / 3) * pull;
		for (let attempt = 0; attempt < TURN_ATTEMPTS; attempt++) {
			const bearing = toCentre + (random() * 2 - 1) * spread;
			const side = random() < 0.5 ? -1 : 1;
			const first = pointAt(from, radiusMeters, bearing);
			const second = pointAt(from, radiusMeters, bearing + side * apart);
			if (
				this.edgeScore(first) <= TURN_SCORE &&
				this.edgeScore(second) <= TURN_SCORE
			) {
				return [first, second];
			}
		}
		// A zone small for the radius, or a taxi at an odd corner: halfway to the centre, and
		// the centre
		return [home.pointAtScore(from, home.scoreOf(from) / 2), home.centre];
	}

	// The zone the point lies deepest in (lowest edge score)
	private homeOf(point: GeoPoint): Zone {
		let best = this.zones[0];
		let bestScore = best.scoreOf(point);
		for (const zone of this.zones.slice(1)) {
			const score = zone.scoreOf(point);
			if (score < bestScore) {
				best = zone;
				bestScore = score;
			}
		}
		return best;
	}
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
