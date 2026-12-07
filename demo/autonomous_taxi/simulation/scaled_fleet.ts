import type { Coverage, GeoPoint } from "../demo_events.js";
import type { DemoScenario } from "../demo_network.js";
import { straightLineDistance } from "./road_routes.js";
import type { TaxiConfig, TaxiFleetConfig } from "./taxi_behavior.js";

// The demo at another size: the scenario's fleet grown (or cut) to a number of taxis, and random
// rides inside a zone, for the crowd of riders (crowd.ts) and the load test (scripts/load/).
// Operators on private zones keep their own vehicles; the others share the rest in the proportion
// they have now. An operator keeps its configured vehicles first, then gets copies of them, each
// with its own id, plate and name, starting at a random point of its zones.
// Used by: run_demo.ts (--taxis), crowd.ts, scripts/load/load_driver.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const E7 = 10_000_000;
// Meters per degree of latitude (WGS 84, rounded)
const METERS_PER_DEGREE = 111_320;
// Rides of the crowd: at least and at most this far, as the crow flies
const MIN_RIDE_METERS = 1_000;
const MAX_RIDE_METERS = 6_000;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Random places
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A repeatable random source (a linear congruential generator), so runs of the same size compare
export function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return state / 4_294_967_296;
	};
}

// Whether the point lies in the coverage: within the circle, or inside the polygon (ray casting)
export function covers(coverage: Coverage, point: GeoPoint): boolean {
	if (coverage.$type === "com.hivemind-network.defs#geoCircle") {
		return (
			straightLineDistance(coverage.center, point) <= coverage.radiusMeters
		);
	}
	const { points } = coverage;
	let inside = false;
	for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
		const a = points[i];
		const b = points[j];
		if (
			a.latE7 > point.latE7 !== b.latE7 > point.latE7 &&
			point.lonE7 <
				((b.lonE7 - a.lonE7) * (point.latE7 - a.latE7)) / (b.latE7 - a.latE7) +
					a.lonE7
		) {
			inside = !inside;
		}
	}
	return inside;
}

// A uniform random point of the coverage (rejection sampling in its bounding box)
export function pointIn(coverage: Coverage, random: () => number): GeoPoint {
	const box =
		coverage.$type === "com.hivemind-network.defs#geoCircle"
			? boxOfCircle(coverage.center, coverage.radiusMeters)
			: {
					minLat: Math.min(...coverage.points.map(({ latE7 }) => latE7)),
					maxLat: Math.max(...coverage.points.map(({ latE7 }) => latE7)),
					minLon: Math.min(...coverage.points.map(({ lonE7 }) => lonE7)),
					maxLon: Math.max(...coverage.points.map(({ lonE7 }) => lonE7)),
				};
	for (let attempt = 0; attempt < 10_000; attempt++) {
		const point = {
			latE7: Math.round(box.minLat + random() * (box.maxLat - box.minLat)),
			lonE7: Math.round(box.minLon + random() * (box.maxLon - box.minLon)),
		};
		if (covers(coverage, point)) {
			return point;
		}
	}
	throw new Error("No point found in the coverage");
}

// A ride inside one coverage, 1 to 6 km as the crow flies: between two places on the roads where
// enough are known (the taxis' courses, crowd.ts), else from anywhere in the coverage
export function rideIn(
	coverage: Coverage,
	random: () => number,
	places: readonly GeoPoint[] = [],
): { pickup: GeoPoint; dropoff: GeoPoint } {
	const inside = places.filter((place) => covers(coverage, place));
	if (inside.length > 1) {
		for (let attempt = 0; attempt < 200; attempt++) {
			const pickup = inside[Math.floor(random() * inside.length)];
			const dropoff = inside[Math.floor(random() * inside.length)];
			const meters = straightLineDistance(pickup, dropoff);
			if (meters >= MIN_RIDE_METERS && meters <= MAX_RIDE_METERS) {
				return { pickup, dropoff };
			}
		}
	}
	for (let attempt = 0; attempt < 1_000; attempt++) {
		const pickup = pointIn(coverage, random);
		const dropoff = offset(
			pickup,
			MIN_RIDE_METERS + random() * (MAX_RIDE_METERS - MIN_RIDE_METERS),
			random() * 2 * Math.PI,
		);
		if (covers(coverage, dropoff)) {
			return { pickup, dropoff };
		}
	}
	throw new Error("No ride found in the coverage");
}

// The public zones riders ask for rides in
export function publicCoverages(scenario: DemoScenario): Coverage[] {
	return scenario.feedOwners.flatMap(({ feeds }) =>
		feeds
			.filter(({ declaration }) => declaration.access === "public")
			.map(({ declaration }) => declaration.coverage as Coverage),
	);
}

function boxOfCircle(center: GeoPoint, radiusMeters: number) {
	const latDelta = (radiusMeters / METERS_PER_DEGREE) * E7;
	const lonDelta =
		(radiusMeters /
			(METERS_PER_DEGREE * Math.cos((center.latE7 / E7) * (Math.PI / 180)))) *
		E7;
	return {
		minLat: center.latE7 - latDelta,
		maxLat: center.latE7 + latDelta,
		minLon: center.lonE7 - lonDelta,
		maxLon: center.lonE7 + lonDelta,
	};
}

function offset(from: GeoPoint, meters: number, bearing: number): GeoPoint {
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

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Scaled fleet
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The scenario with about taxiCount taxis (the private zones' own vehicles always count)
export function scaledFleet(
	fleet: TaxiFleetConfig,
	scenario: DemoScenario,
	taxiCount: number,
	random: () => number,
): { fleet: TaxiFleetConfig; scenario: DemoScenario } {
	const zoneOf = new Map(
		scenario.feedOwners.flatMap(({ feeds }) =>
			feeds.map(({ rkey, declaration }) => [
				rkey,
				{
					coverage: declaration.coverage as Coverage,
					access: declaration.access,
				},
			]),
		),
	);
	const vehicleById = new Map(
		fleet.vehicles.map((vehicle) => [vehicle.id, vehicle]),
	);
	const isPrivate = (operator: DemoScenario["operators"][number]) =>
		operator.feeds.every((rkey) => zoneOf.get(rkey)?.access === "private");
	const fixed = scenario.operators
		.filter(isPrivate)
		.reduce((sum, { vehicles }) => sum + vehicles.length, 0);
	const scaling = scenario.operators.filter((operator) => !isPrivate(operator));
	const scalingVehicles = scaling.reduce(
		(sum, { vehicles }) => sum + vehicles.length,
		0,
	);
	const toShare = Math.max(scaling.length, taxiCount - fixed);

	const vehicles: TaxiConfig[] = [];
	const operators = scenario.operators.map((operator) => {
		const own = operator.vehicles.map(
			(id) => vehicleById.get(id) as TaxiConfig,
		);
		if (isPrivate(operator)) {
			vehicles.push(...own);
			return operator;
		}
		const share = Math.max(
			1,
			Math.round((toShare * operator.vehicles.length) / scalingVehicles),
		);
		const coverages = operator.feeds.map(
			(rkey) => zoneOf.get(rkey)?.coverage as Coverage,
		);
		const chosen = own.slice(0, share);
		for (let index = own.length; index < share; index++) {
			const template = own[index % own.length];
			const number = index + 1;
			const coverage = coverages[Math.floor(random() * coverages.length)];
			chosen.push({
				...template,
				id: `${template.id.replace(/-\d+$/, "")}-${number}`,
				displayName: `${template.displayName.replace(/ \d+$/, "")} ${number}`,
				plate: `${template.plate.replace(/-\d+$/, "")}-${String(number).padStart(3, "0")}`,
				start: pointIn(coverage, random),
			});
		}
		vehicles.push(...chosen);
		return { ...operator, vehicles: chosen.map(({ id }) => id) };
	});
	return {
		fleet: { ...fleet, vehicles },
		scenario: { ...scenario, operators },
	};
}
