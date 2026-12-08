import type { Coverage, GeoPoint } from "../demo_events.js";
import type { DemoScenario } from "../demo_network.js";
import { type RoadRouter, straightLineDistance } from "./road_routes.js";
import type { TaxiConfig, TaxiFleetConfig } from "./taxi_behavior.js";

// The demo at another size: the scenario's fleet grown (or cut) to a number of taxis, and random
// rides, for the crowd of riders (crowd.ts) and the load test (scripts/load/). Where the added
// taxis and the riders go is config/spawn_zones.json: each zone's share of them. A zone's taxis
// are copies of the vehicles of the operators that serve it, taken in turn, each with its own id,
// plate and name, cruising in that zone (TaxiConfig.homeZone) and starting at a uniform random
// point of it; with a route service, on the road nearest that point (startsOnRoads). A rider's
// ride starts in a zone drawn by the riders' shares and ends 1 to 15 km away, anywhere a zone that
// covers the pickup covers too, so the taxis of that zone can take the whole ride (rideFrom).
// Operators on private zones keep their own vehicles. Cutting the fleet keeps each public
// operator's first vehicles, in the proportion the operators have now.
// Used by: run_demo.ts (--taxis), crowd.ts, scripts/load/load_driver.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const E7 = 10_000_000;
// Meters per degree of latitude (WGS 84, rounded)
const METERS_PER_DEGREE = 111_320;
// Rides of the crowd: at least and at most this far, as the crow flies
const MIN_RIDE_METERS = 1_000;
const MAX_RIDE_METERS = 15_000;
// Tries for a ride that fits (its drop-off in reach and covered) before giving up for now
const MAX_RIDE_ATTEMPTS = 200;
// Copies placed on the roads at once (each one route request; the router keeps its own pace)
const ROAD_START_CONCURRENCY = 8;
// Starts a copy draws until the nearest road lies close enough (startsOnRoads)
const MAX_ROAD_START_TRIES = 4;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Spawn zones
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// config/spawn_zones.json: for the added taxis and for the riders, each zone (a feed's rkey in
// config/scenario.json) with its parts; a zone's share is its parts over all parts of the list
export interface SpawnZonesConfig {
	taxis: readonly ZoneParts[];
	riders: readonly ZoneParts[];
}

export interface ZoneParts {
	zone: string;
	parts: number;
}

// A zone with its share of the taxis or the riders (0 to 1)
export interface WeightedZone {
	rkey: string;
	coverage: Coverage;
	share: number;
}

// The zones of a list with their shares; throws for a zone the scenario has no public feed for,
// or for parts that are not positive
export function weightedZones(
	scenario: DemoScenario,
	list: readonly ZoneParts[],
): WeightedZone[] {
	const publicZones = new Map(
		scenario.feedOwners.flatMap(({ feeds }) =>
			feeds
				.filter(({ declaration }) => declaration.access === "public")
				.map(({ rkey, declaration }) => [
					rkey,
					declaration.coverage as Coverage,
				]),
		),
	);
	const total = list.reduce((sum, { parts }) => sum + parts, 0);
	return list.map(({ zone, parts }) => {
		const coverage = publicZones.get(zone);
		if (coverage === undefined) {
			throw new Error(
				`spawn_zones.json: ${zone} is not a public zone of scenario.json`,
			);
		}
		if (!(Number.isFinite(parts) && parts > 0)) {
			throw new Error(`spawn_zones.json: ${zone} needs parts above 0`);
		}
		return { rkey: zone, coverage, share: parts / total };
	});
}

// A zone drawn by the shares
export function drawZone(
	zones: readonly WeightedZone[],
	random: () => number,
): WeightedZone {
	let left = random();
	for (const zone of zones) {
		left -= zone.share;
		if (left < 0) {
			return zone;
		}
	}
	return zones[zones.length - 1];
}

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

// A uniform random point of the coverage: every place in it as likely as any other (rejection
// sampling in its bounding box)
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

// Places on the roads the demo knows, to draw a ride's ends from (road_cells.ts)
export interface KnownRoads {
	sample(
		random: () => number,
		fits: (place: GeoPoint) => boolean,
	): GeoPoint | undefined;
}

// A ride of the crowd from the zone drawn, 1 to 15 km as the crow flies, to anywhere one of the
// zones that cover the pickup covers too: the taxis of that zone can take the whole ride
// (coversWholeTask). With known roads both ends are places on them; without, the pickup is a
// uniform random point of the zone. Undefined when no ride fits for now: no known road in the
// zone yet, or none at a fitting distance
export function rideFrom(
	zone: WeightedZone,
	zones: readonly WeightedZone[],
	random: () => number,
	roads?: KnownRoads,
): { pickup: GeoPoint; dropoff: GeoPoint } | undefined {
	if (roads !== undefined) {
		const pickup = roads.sample(random, (place) =>
			covers(zone.coverage, place),
		);
		const dropoff =
			pickup === undefined
				? undefined
				: destinationFrom(pickup, zones, random, roads);
		return pickup === undefined || dropoff === undefined
			? undefined
			: { pickup, dropoff };
	}
	for (let attempt = 0; attempt < MAX_RIDE_ATTEMPTS; attempt++) {
		const pickup = pointIn(zone.coverage, random);
		const dropoff = destinationFrom(pickup, zones, random, undefined, 1);
		if (dropoff !== undefined) {
			return { pickup, dropoff };
		}
	}
	return undefined;
}

// A destination for a ride from the pickup, as rideFrom draws one: 1 to 15 km away, where a zone
// that covers the pickup covers too; on a known road if there are any. A person's next ride
// starts where the last one ended, and goes here (run_demo.ts). Undefined when none fits
export function destinationFrom(
	pickup: GeoPoint,
	zones: readonly WeightedZone[],
	random: () => number,
	roads?: KnownRoads,
	attempts = MAX_RIDE_ATTEMPTS,
): GeoPoint | undefined {
	const covering = zones.filter(({ coverage }) => covers(coverage, pickup));
	const fits = (dropoff: GeoPoint) => {
		const meters = straightLineDistance(pickup, dropoff);
		return (
			meters >= MIN_RIDE_METERS &&
			meters <= MAX_RIDE_METERS &&
			covering.some(({ coverage }) => covers(coverage, dropoff))
		);
	};
	if (roads !== undefined) {
		return roads.sample(random, fits);
	}
	for (let attempt = 0; attempt < attempts; attempt++) {
		const dropoff = offset(
			pickup,
			MIN_RIDE_METERS + random() * (MAX_RIDE_METERS - MIN_RIDE_METERS),
			random() * 2 * Math.PI,
		);
		if (fits(dropoff)) {
			return dropoff;
		}
	}
	return undefined;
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

// The scenario with about taxiCount taxis (the private zones' own vehicles always count), and the
// ids of the copies among them. Growing keeps every configured vehicle and adds copies to the
// taxis' zones by their shares (rounded, at least one per zone); cutting keeps each public
// operator's first vehicles in the proportion the operators have now
export function scaledFleet(
	fleet: TaxiFleetConfig,
	scenario: DemoScenario,
	taxiCount: number,
	taxiZones: readonly WeightedZone[],
	random: () => number,
): { fleet: TaxiFleetConfig; scenario: DemoScenario; copies: string[] } {
	const access = new Map(
		scenario.feedOwners.flatMap(({ feeds }) =>
			feeds.map(({ rkey, declaration }) => [rkey, declaration.access]),
		),
	);
	const vehicleById = new Map(
		fleet.vehicles.map((vehicle) => [vehicle.id, vehicle]),
	);
	const isPrivate = (operator: DemoScenario["operators"][number]) =>
		operator.feeds.every((rkey) => access.get(rkey) === "private");
	const configured = scenario.operators.reduce(
		(sum, { vehicles }) => sum + vehicles.length,
		0,
	);

	// Fewer taxis than configured: each public operator keeps its share of its first vehicles
	if (taxiCount < configured) {
		return { ...cutFleet(fleet, scenario, taxiCount, isPrivate), copies: [] };
	}

	// More: every configured vehicle, and copies by the zones' shares. A zone's copies come from
	// the public operators that serve it, in turn (in the scenario's order), each copy from its
	// operator's vehicles in turn
	const added = new Map<string, TaxiConfig[]>();
	const copies: string[] = [];
	const toAdd = taxiCount - configured;
	for (const zone of taxiZones) {
		const serving = scenario.operators.filter(
			(candidate) =>
				!isPrivate(candidate) &&
				candidate.feeds.includes(zone.rkey) &&
				candidate.vehicles.length > 0,
		);
		if (serving.length === 0) {
			throw new Error(
				`spawn_zones.json: no operator with vehicles serves ${zone.rkey}`,
			);
		}
		const count = toAdd === 0 ? 0 : Math.max(1, Math.round(toAdd * zone.share));
		for (let index = 0; index < count; index++) {
			const operator = serving[index % serving.length];
			const own = operator.vehicles.map(
				(id) => vehicleById.get(id) as TaxiConfig,
			);
			const list = added.get(operator.name) ?? [];
			added.set(operator.name, list);
			const number = own.length + list.length + 1;
			const template = own[(number - 1) % own.length];
			const id = `${template.id.replace(/-\d+$/, "")}-${number}`;
			list.push({
				...template,
				id,
				displayName: `${template.displayName.replace(/ \d+$/, "")} ${number}`,
				plate: `${template.plate.replace(/-\d+$/, "")}-${String(number).padStart(3, "0")}`,
				start: pointIn(zone.coverage, random),
				homeZone: zone.rkey,
				pricing: fleet.pricingByZone?.[zone.rkey] ?? template.pricing,
			});
			copies.push(id);
		}
	}
	const operators = scenario.operators.map((operator) => ({
		...operator,
		vehicles: [
			...operator.vehicles,
			...(added.get(operator.name) ?? []).map(({ id }) => id),
		],
	}));
	return {
		fleet: {
			...fleet,
			vehicles: [...fleet.vehicles, ...[...added.values()].flat()],
		},
		scenario: { ...scenario, operators },
		copies,
	};
}

function cutFleet(
	fleet: TaxiFleetConfig,
	scenario: DemoScenario,
	taxiCount: number,
	isPrivate: (operator: DemoScenario["operators"][number]) => boolean,
): { fleet: TaxiFleetConfig; scenario: DemoScenario } {
	const fixed = scenario.operators
		.filter(isPrivate)
		.reduce((sum, { vehicles }) => sum + vehicles.length, 0);
	const scaling = scenario.operators.filter((operator) => !isPrivate(operator));
	const scalingVehicles = scaling.reduce(
		(sum, { vehicles }) => sum + vehicles.length,
		0,
	);
	const toShare = Math.max(scaling.length, taxiCount - fixed);
	const kept = new Set<string>();
	const operators = scenario.operators.map((operator) => {
		const share = isPrivate(operator)
			? operator.vehicles.length
			: Math.max(
					1,
					Math.round((toShare * operator.vehicles.length) / scalingVehicles),
				);
		const vehicles = operator.vehicles.slice(0, share);
		for (const id of vehicles) {
			kept.add(id);
		}
		return { ...operator, vehicles };
	});
	return {
		fleet: {
			...fleet,
			vehicles: fleet.vehicles.filter(({ id }) => kept.has(id)),
		},
		scenario: { ...scenario, operators },
	};
}

// The copies' starts moved onto the road nearest each, as the route service finds it (a request
// per try, a few copies at a time, at the router's pace), so a taxi comes in on a road. A start
// whose nearest road lies farther than maxOffRoadMeters (the wild parts of the county) is drawn
// again in the copy's zone, up to MAX_ROAD_START_TRIES times; then the last road found is taken.
// A start the service cannot answer for stays where it is
export async function startsOnRoads(
	fleet: TaxiFleetConfig,
	copies: readonly string[],
	router: RoadRouter,
	options: {
		maxOffRoadMeters: number;
		coverageOf: (zone: string) => Coverage | undefined;
		random: () => number;
	},
): Promise<TaxiFleetConfig> {
	const ids = new Set(copies);
	const vehicles = [...fleet.vehicles];
	let next = 0;
	const place = async (vehicle: TaxiConfig): Promise<GeoPoint | undefined> => {
		const coverage =
			vehicle.homeZone === undefined
				? undefined
				: options.coverageOf(vehicle.homeZone);
		let start = vehicle.start;
		let road: GeoPoint | undefined;
		for (let attempt = 0; attempt < MAX_ROAD_START_TRIES; attempt++) {
			// A way from the start to itself: its first road point is the nearest road
			const legs = await router.route([start, start]);
			if (!Array.isArray(legs) || legs[0]?.onRoads !== true) {
				return road;
			}
			road = legs[0].points[1];
			if (
				legs[0].startToRoadMeters <= options.maxOffRoadMeters ||
				coverage === undefined
			) {
				return road;
			}
			start = pointIn(coverage, options.random);
		}
		return road;
	};
	const placeNext = async () => {
		while (next < vehicles.length) {
			const index = next++;
			const vehicle = vehicles[index];
			if (!ids.has(vehicle.id)) {
				continue;
			}
			const road = await place(vehicle);
			if (road !== undefined) {
				vehicles[index] = { ...vehicle, start: road };
			}
		}
	};
	await Promise.all(
		Array.from({ length: ROAD_START_CONCURRENCY }, () => placeNext()),
	);
	return { ...fleet, vehicles };
}
