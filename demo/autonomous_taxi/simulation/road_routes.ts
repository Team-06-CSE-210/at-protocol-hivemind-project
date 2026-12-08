import type { GeoPoint } from "../../../core/protocol/interfaces/internal/types.js";

// Routes along the roads for the simulated taxis: where a taxi drives and how long each stretch
// takes. TaxiBehavior asks a RoadRouter for its course; without one, or when the service cannot
// answer, it drives in a straight line (straightRoute), as before.
// OsrmRoadRouter asks a service that answers in OSRM's format: an OSRM server of one's own
// (ADR-023), FOSSGIS's public one, or Mapbox's Directions API (with live traffic). A service that
// answers otherwise is another RoadRouter, and nothing else changes.
// Used by: simulation/taxi_behavior.ts, demo_network.ts, run_demo.ts, config/demo_config.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Mean Earth radius R1 = 6,371,008.8 m (IUGG, from GRS 80; Moritz 2000)
const EARTH_RADIUS_METERS = 6_371_008.8;
const DEG_E7_TO_RAD = Math.PI / 180 / 1e7;
const E7 = 1e7;
// Speed for the way between a stop and the road when the service gives no road to average over
// (both stops snapped onto the same point): 30 km/h, a city street's limit in much of the world
const FALLBACK_METERS_PER_SECOND = 30_000 / 3600;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Routes
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// One leg of a course: from one stop to the next
export interface RoadRoute {
	// The way, from the exact start to the exact end
	points: GeoPoint[];
	// Simulated seconds from the start to each point: as many as points, the first 0
	secondsAt: number[];
	// Meters from the start to each point: as many as points, the first 0
	metersAt: number[];
	// Along the roads; false for a straight line
	onRoads: boolean;
	// Meters from the exact start onto the nearest road the service found, and from the road to
	// the exact end: how far the stops lie off the road (0 for a straight line). The leg covers
	// them in a straight line, at the leg's average speed.
	startToRoadMeters: number;
	roadToEndMeters: number;
}

// The service's answer that no road joins the stops: their roads do not connect (an island), or a
// stop lies beyond the reach of any road. An answer, unlike undefined, so not reported as an error.
export const NO_ROAD = "noRoad";

// How long and how far one leg is, without its way: all an offer needs
export interface LegEstimate {
	meters: number;
	seconds: number;
}

export interface RoadRouter {
	// Find the legs between consecutive stops (stops.length - 1 of them); NO_ROAD when the service
	// answers that no road joins them; undefined when it cannot answer. Either way the caller
	// drives in straight lines instead. Never rejects: an implementation reports why it could not
	// answer to its own onError. Once signal aborts, the caller no longer needs the answer: a
	// request still waiting for its turn is never sent and one in flight is given up, both
	// answering undefined without an error.
	route(
		stops: GeoPoint[],
		signal?: AbortSignal,
	): Promise<RoadRoute[] | typeof NO_ROAD | undefined>;
	// The same legs as meters and seconds only, for a router that can tell them without the way:
	// a far smaller answer than route()'s, with the same totals. As route() otherwise. None: use
	// estimateLegs, which asks route() and adds the legs up
	estimate?(
		stops: GeoPoint[],
		signal?: AbortSignal,
	): Promise<LegEstimate[] | typeof NO_ROAD | undefined>;
	// The service has no rate limit and sends no bill (one's own): whoever asks need not ration
	// its requests. A taxi then prices every offer along the roads at once, instead of estimating
	// first and waiting to be asked (ADR-023)
	readonly unmetered?: boolean;
}

// The legs between the stops as meters and seconds: from the router's estimate() if it has one,
// else from its routes
export async function estimateLegs(
	router: RoadRouter,
	stops: GeoPoint[],
	signal?: AbortSignal,
): Promise<LegEstimate[] | typeof NO_ROAD | undefined> {
	if (router.estimate !== undefined) {
		return router.estimate(stops, signal);
	}
	const legs = await router.route(stops, signal);
	return Array.isArray(legs)
		? legs.map((leg) => ({ meters: lengthOf(leg), seconds: durationOf(leg) }))
		: legs;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// OSRM
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface OsrmRoutingConfig {
	// Shown in the runner's log
	readonly name: string;
	// Requests go to <baseUrl>/<routePath>/<lon,lat;…>
	readonly baseUrl: string;
	// For a service one runs oneself: the environment variable (.env) with its base URL, which
	// then stands in for baseUrl. The service is used only where the variable is set
	readonly baseUrlVariable?: string;
	// The route endpoint with its profile: "route/v1/driving" on an OSRM server,
	// "directions/v5/mapbox/driving-traffic" on Mapbox
	readonly routePath: string;
	// The environment variable (.env) with the access token the service needs; none: no token
	readonly accessTokenVariable?: string;
	// Credit the map shows while a course follows this service's roads, as its terms ask
	readonly attribution: string;
	// Sent with every request: public services ask for a name to contact
	readonly userAgent: string;
	// Least time between two requests, from the service's rate limit; 0 for none
	readonly minIntervalMs: number;
	// Requests in flight at once at most, so a start with hundreds of taxis does not open hundreds
	// of connections; none: no limit (a paced service has few in flight anyway)
	readonly maxConcurrent?: number;
	// No rate limit and no bill (RoadRouter.unmetered): one's own service
	readonly unmetered?: boolean;
	// Times a request is sent again when its connection failed before any answer; none: never.
	// For OSRM's own server, which ends a kept-alive connection after 512 requests without saying
	// so on the last answer, so now and then a request goes out on a connection just closed
	readonly retries?: number;
	// A request that takes longer is given up, and the taxi drives in a straight line
	readonly timeoutMs: number;
}

export interface OsrmRoadRouterOptions {
	// Why a request found no route (offline, timed out, an error or an answer it cannot read);
	// the taxi then drives in straight lines
	onError?: (error: unknown) => void;
	// The service's access token, if it needs one (routeServiceOf); never logged
	accessToken?: string;
	// Injected so tests run without the network
	fetchRoute?: typeof fetch;
}

// The first service of the list that can be used: one's own whose base URL variable is set in the
// environment (returned with that URL as its baseUrl), one whose access token variable is set, or
// one that needs neither. Undefined if none can.
export function routeServiceOf(
	services: readonly OsrmRoutingConfig[],
	environment: Readonly<Record<string, string | undefined>>,
): { service: OsrmRoutingConfig; accessToken?: string } | undefined {
	for (const service of services) {
		if (service.baseUrlVariable !== undefined) {
			const baseUrl = environment[service.baseUrlVariable]?.trim();
			if (baseUrl === undefined || baseUrl === "") {
				continue;
			}
			// A trailing slash would double the one before the route path
			return { service: { ...service, baseUrl: baseUrl.replace(/\/+$/, "") } };
		}
		if (service.accessTokenVariable === undefined) {
			return { service };
		}
		const accessToken = environment[service.accessTokenVariable];
		if (accessToken !== undefined && accessToken !== "") {
			return { service, accessToken };
		}
	}
	return undefined;
}

// The route request's options for the whole way with the time of every stretch, and for the
// legs' totals alone (http://project-osrm.org/docs/v5.24.0/api/#route-service; Mapbox's Directions
// API takes the same)
const WAY_OPTIONS =
	"overview=full&geometries=geojson&annotations=distance,duration";
const TOTALS_OPTIONS = "overview=false";

// The parts of an OSRM route answer this file reads (http://project-osrm.org/docs/v5.24.0/api/)
interface OsrmRoute {
	// overview=full&geometries=geojson: every point of the whole route, [lon, lat]
	coordinates: [number, number][];
	// annotations=distance,duration: per stretch between two points of the geometry, by leg. The
	// durations include the leg's turns (withTurns)
	legs: { distance: number[]; duration: number[] }[];
}

// Routes from a service that answers in OSRM's format. One instance serves all taxis, so they
// share its pace and its limit of requests in flight.
export class OsrmRoadRouter implements RoadRouter {
	readonly unmetered: boolean;
	// The requests' turns, one after another, and when the latest request was actually sent
	private turns: Promise<void> = Promise.resolve();
	private lastSentAt = Number.NEGATIVE_INFINITY;
	// Requests in flight, and how to wake the request whose turn it is while it waits for one of
	// them to end (config.maxConcurrent); turns run one after another, so one waits at most
	private inFlight = 0;
	private slotFreed?: () => void;
	private readonly fetchRoute: typeof fetch;

	// Keep the settings and the options
	constructor(
		private readonly config: OsrmRoutingConfig,
		private readonly options: OsrmRoadRouterOptions = {},
	) {
		this.fetchRoute = options.fetchRoute ?? fetch;
		this.unmetered = config.unmetered === true;
	}

	// Ask the service for the legs between the stops, one request for all of them
	async route(
		stops: GeoPoint[],
		signal?: AbortSignal,
	): Promise<RoadRoute[] | typeof NO_ROAD | undefined> {
		return this.ask(stops, WAY_OPTIONS, signal, (body) => {
			const route = parseOsrmRoute(body);
			return route === undefined ? undefined : legsOf(route, stops);
		});
	}

	// Ask the service for the legs' meters and seconds only: the same request without the way,
	// so the answer is about 1 KB instead of every point of the route
	async estimate(
		stops: GeoPoint[],
		signal?: AbortSignal,
	): Promise<LegEstimate[] | typeof NO_ROAD | undefined> {
		return this.ask(stops, TOTALS_OPTIONS, signal, (body) =>
			parseOsrmTotals(body, stops),
		);
	}

	// One request: its turn and a free slot, then the answer read with `read`; NO_ROAD and
	// undefined as RoadRouter.route describes them
	private async ask<Answer>(
		stops: GeoPoint[],
		routeOptions: string,
		signal: AbortSignal | undefined,
		read: (body: unknown) => Answer | undefined,
	): Promise<Answer | typeof NO_ROAD | undefined> {
		// Its turn, minIntervalMs after the request before, and a slot among those in flight; a
		// request no longer needed gives up its turn
		if (!(await this.waitForTurn(signal))) {
			return undefined;
		}
		const coordinates = stops
			.map(({ latE7, lonE7 }) => `${lonE7 / E7},${latE7 / E7}`)
			.join(";");
		const { accessToken } = this.options;
		const url = `${this.config.baseUrl}/${this.config.routePath}/${coordinates}?${routeOptions}${accessToken === undefined ? "" : `&access_token=${encodeURIComponent(accessToken)}`}`;
		try {
			const response = await this.send(
				url,
				signal === undefined
					? AbortSignal.timeout(this.config.timeoutMs)
					: AbortSignal.any([
							AbortSignal.timeout(this.config.timeoutMs),
							signal,
						]),
			);
			const body: unknown = await response.json().catch(() => undefined);
			// OSRM and Mapbox answer this with a code, whatever the HTTP status
			if (isNoRoadAnswer(body)) {
				return NO_ROAD;
			}
			if (!response.ok) {
				throw new Error(`${this.config.name}: HTTP ${response.status}`);
			}
			const answer = read(body);
			if (answer === undefined) {
				throw new Error(`${this.config.name}: no route in the answer`);
			}
			return answer;
		} catch (error) {
			// Offline, timed out, an error or an answer it cannot read: the caller drives in
			// straight lines. Given up by the caller: not an error
			if (!signal?.aborted) {
				this.options.onError?.(error);
			}
			return undefined;
		} finally {
			this.release();
		}
	}

	// Send the request, and again (config.retries times at most) if its connection fails before
	// any answer. Not once the time is up or the caller gave up: that failure is final
	private async send(url: string, signal: AbortSignal): Promise<Response> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.fetchRoute(url, {
					headers: { "User-Agent": this.config.userAgent },
					signal,
				});
			} catch (error) {
				if (attempt >= (this.config.retries ?? 0) || signal.aborted) {
					throw error;
				}
			}
		}
	}

	// Wait until the requests before have had their turn, minIntervalMs have passed since the
	// previous one was actually sent, and fewer than maxConcurrent are in flight. Turns run one
	// after another and measure from the clock when they start, so timers that fire late together
	// never release a burst. False if signal aborted first: the turn is given up without counting
	// as a request sent, so the next waits no longer for it. True: the caller holds a slot until
	// it calls release()
	private waitForTurn(signal?: AbortSignal): Promise<boolean> {
		const turn = this.turns.then(async () => {
			let waitMs = this.lastSentAt + this.config.minIntervalMs - Date.now();
			while (waitMs > 0 && !signal?.aborted) {
				await new Promise((resolve) => setTimeout(resolve, waitMs));
				waitMs = this.lastSentAt + this.config.minIntervalMs - Date.now();
			}
			const limit = this.config.maxConcurrent ?? Number.POSITIVE_INFINITY;
			while (this.inFlight >= limit && !signal?.aborted) {
				// Until a request ends, or this one is called off
				await new Promise<void>((resolve) => {
					this.slotFreed = resolve;
					signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				this.slotFreed = undefined;
			}
			if (signal?.aborted) {
				return false;
			}
			this.lastSentAt = Date.now();
			this.inFlight++;
			return true;
		});
		this.turns = turn.then(() => {});
		return turn;
	}

	// A request ended: its slot goes to the one that waits for it
	private release(): void {
		this.inFlight--;
		this.slotFreed?.();
	}
}

// An answer that no road joins the stops: NoRoute (roads that do not connect), NoSegment (a stop
// no road reaches) (http://project-osrm.org/docs/v5.24.0/api/#responses)
function isNoRoadAnswer(body: unknown): boolean {
	const code = (body as { code?: unknown } | null | undefined)?.code;
	return code === "NoRoute" || code === "NoSegment";
}

// The first route of an OSRM answer, read from the network as unknown; undefined unless the
// answer is "Ok" and has the shape this file asks for
function parseOsrmRoute(body: unknown): OsrmRoute | undefined {
	const answer = body as {
		code?: unknown;
		routes?: {
			geometry?: { coordinates?: unknown };
			legs?: {
				duration?: unknown;
				annotation?: { distance?: unknown; duration?: unknown };
			}[];
		}[];
	} | null;
	const route = Array.isArray(answer?.routes) ? answer.routes[0] : undefined;
	if (answer?.code !== "Ok" || route === undefined) {
		return undefined;
	}
	const coordinates = route.geometry?.coordinates;
	if (
		!Array.isArray(coordinates) ||
		!coordinates.every(
			(pair) =>
				Array.isArray(pair) && pair.length >= 2 && pair.every(isFiniteNumber),
		) ||
		!Array.isArray(route.legs)
	) {
		return undefined;
	}
	const legs: OsrmRoute["legs"] = [];
	for (const leg of route.legs) {
		const distance = leg?.annotation?.distance;
		const duration = leg?.annotation?.duration;
		if (
			!Array.isArray(distance) ||
			!Array.isArray(duration) ||
			distance.length !== duration.length ||
			![...distance, ...duration].every(isFiniteNumber)
		) {
			return undefined;
		}
		legs.push({ distance, duration: withTurns(duration, leg?.duration) });
	}
	return { coordinates: coordinates as [number, number][], legs };
}

// The legs' meters and seconds of an OSRM answer without its way, read from the network as
// unknown; undefined unless the answer is "Ok" with a leg between every two stops. Each leg
// includes the way from its stop onto the road and from the road to the next stop (the waypoints'
// distances), at the leg's average speed, so its totals are those of route()'s leg (withStops)
function parseOsrmTotals(
	body: unknown,
	stops: GeoPoint[],
): LegEstimate[] | undefined {
	const answer = body as {
		code?: unknown;
		routes?: { legs?: { distance?: unknown; duration?: unknown }[] }[];
		waypoints?: { distance?: unknown }[];
	} | null;
	const legs = Array.isArray(answer?.routes)
		? answer.routes[0]?.legs
		: undefined;
	if (
		answer?.code !== "Ok" ||
		!Array.isArray(legs) ||
		legs.length !== stops.length - 1
	) {
		return undefined;
	}
	// How far each stop lies off its road; 0 where the service does not say
	const offRoad = stops.map((_, index) => {
		const meters = answer.waypoints?.[index]?.distance;
		return isFiniteNumber(meters) && meters > 0 ? meters : 0;
	});
	const roadMeters = legs.map(({ distance }) => distance);
	const roadSeconds = legs.map(({ duration }) => duration);
	if (![...roadMeters, ...roadSeconds].every(isFiniteNumber)) {
		return undefined;
	}
	// As legsOf: a leg with no road of its own takes the whole route's average speed
	const allMeters = (roadMeters as number[]).reduce(
		(sum, value) => sum + value,
		0,
	);
	const allSeconds = (roadSeconds as number[]).reduce(
		(sum, value) => sum + value,
		0,
	);
	const fallbackMetersPerSecond =
		allMeters > 0 && allSeconds > 0
			? allMeters / allSeconds
			: FALLBACK_METERS_PER_SECOND;
	return legs.map((_, index) => {
		const meters = roadMeters[index] as number;
		const seconds = roadSeconds[index] as number;
		const metersPerSecond =
			meters > 0 && seconds > 0 ? meters / seconds : fallbackMetersPerSecond;
		const toAndFromRoad = offRoad[index] + offRoad[index + 1];
		return {
			meters: meters + toAndFromRoad,
			seconds: seconds + toAndFromRoad / metersPerSecond,
		};
	});
}

// The stretches' seconds with the leg's turns in them. An annotation's durations leave out the
// time spent turning, which the leg's duration includes (OSRM API: Annotation object), so
// summed they read short. The difference is spread over the stretches in proportion to their
// time. Kept as they are when the leg's duration is missing or adds nothing.
function withTurns(stretchSeconds: number[], legSeconds: unknown): number[] {
	const summed = stretchSeconds.reduce((sum, value) => sum + value, 0);
	if (!isFiniteNumber(legSeconds) || summed <= 0 || legSeconds <= summed) {
		return stretchSeconds;
	}
	return stretchSeconds.map((seconds) => (seconds * legSeconds) / summed);
}

// The legs of an OSRM route. Its geometry runs from the stops as snapped onto the road, so each
// leg starts at the exact stop and ends at the next (withStops).
function legsOf(route: OsrmRoute, stops: GeoPoint[]): RoadRoute[] | undefined {
	if (route.legs.length !== stops.length - 1) {
		return undefined;
	}
	// The whole route's average speed, for a leg with no road of its own to average over
	const allMeters = route.legs.flatMap(({ distance }) => distance);
	const allSeconds = route.legs.flatMap(({ duration }) => duration);
	const routeMeters = allMeters.reduce((sum, value) => sum + value, 0);
	const routeSeconds = allSeconds.reduce((sum, value) => sum + value, 0);
	const fallbackMetersPerSecond =
		routeMeters > 0 && routeSeconds > 0
			? routeMeters / routeSeconds
			: FALLBACK_METERS_PER_SECOND;
	const legs: RoadRoute[] = [];
	let first = 0;
	for (const [index, { distance, duration }] of route.legs.entries()) {
		const roadPoints = route.coordinates
			.slice(first, first + duration.length + 1)
			.map(([lon, lat]) => ({
				latE7: Math.round(lat * E7),
				lonE7: Math.round(lon * E7),
			}));
		if (roadPoints.length !== duration.length + 1) {
			return undefined;
		}
		legs.push(
			withStops(
				stops[index],
				stops[index + 1],
				roadPoints,
				distance,
				duration,
				fallbackMetersPerSecond,
			),
		);
		first += duration.length;
	}
	return legs;
}

// A leg from its road points and stretches, with the short ways from the start onto the road and
// from the road to the end, taken at the leg's average speed, or at fallbackMetersPerSecond when
// the leg has no road to average over
export function withStops(
	start: GeoPoint,
	end: GeoPoint,
	roadPoints: GeoPoint[],
	meters: number[],
	seconds: number[],
	fallbackMetersPerSecond: number,
): RoadRoute {
	const roadMeters = meters.reduce((sum, value) => sum + value, 0);
	const roadSeconds = seconds.reduce((sum, value) => sum + value, 0);
	const metersPerSecond =
		roadMeters > 0 && roadSeconds > 0
			? roadMeters / roadSeconds
			: fallbackMetersPerSecond;
	const secondsFor = (wayMeters: number) => wayMeters / metersPerSecond;

	const points = [start];
	const secondsAt = [0];
	const metersAt = [0];
	const add = (
		point: GeoPoint,
		stretchMeters: number,
		stretchSeconds: number,
	) => {
		points.push(point);
		metersAt.push((metersAt.at(-1) ?? 0) + stretchMeters);
		secondsAt.push((secondsAt.at(-1) ?? 0) + stretchSeconds);
	};

	const onto = straightLineDistance(start, roadPoints[0]);
	add(roadPoints[0], onto, secondsFor(onto));
	for (let index = 1; index < roadPoints.length; index++) {
		add(roadPoints[index], meters[index - 1], seconds[index - 1]);
	}
	const off = straightLineDistance(roadPoints[roadPoints.length - 1], end);
	add(end, off, secondsFor(off));
	return {
		points,
		secondsAt,
		metersAt,
		onRoads: true,
		startToRoadMeters: onto,
		roadToEndMeters: off,
	};
}

// A number that is neither NaN nor infinite
function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Legs: straight ones, and readers for any leg
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A straight leg at a constant speed: the course when no service answers
export function straightRoute(
	start: GeoPoint,
	end: GeoPoint,
	speedMetersPerSecond: number,
): RoadRoute {
	const meters = straightLineDistance(start, end);
	return {
		points: [start, end],
		secondsAt: [0, meters / speedMetersPerSecond],
		metersAt: [0, meters],
		onRoads: false,
		startToRoadMeters: 0,
		roadToEndMeters: 0,
	};
}

// The stops, by index, that lie farther than maxMeters off the roads of the legs between them
// (stop i starts leg i; the last stop ends the last leg)
export function stopsFarFromRoad(
	legs: RoadRoute[],
	maxMeters: number,
): number[] {
	const offRoadMeters = [
		...legs.map(({ startToRoadMeters }) => startToRoadMeters),
		legs.at(-1)?.roadToEndMeters ?? 0,
	];
	return offRoadMeters.flatMap((meters, stop) =>
		meters > maxMeters ? [stop] : [],
	);
}

// Where each stop meets the road: the point of the road the service snapped it onto, the place
// for a vehicle to stop when the stop itself lies in a building or a park. The stop itself for a
// straight leg, which knows no road (stop i starts leg i; the last stop ends the last leg)
export function roadsideStops(legs: RoadRoute[]): GeoPoint[] {
	const last = legs.at(-1);
	if (last === undefined) {
		return [];
	}
	const startOf = ({ points, onRoads }: RoadRoute) =>
		onRoads && points.length > 2 ? points[1] : points[0];
	const endOf = ({ points, onRoads }: RoadRoute) =>
		points[
			onRoads && points.length > 2 ? points.length - 2 : points.length - 1
		];
	return [...legs.map(startOf), endOf(last)];
}

// The legs' roads in a row as one way, without the stretches between a stop and its road: for
// a round through stops picked at random, which may lie in a building. Undefined unless every
// leg follows the roads
export function joinRoads(legs: RoadRoute[]): RoadRoute | undefined {
	const points: GeoPoint[] = [];
	const secondsAt: number[] = [];
	const metersAt: number[] = [];
	for (const leg of legs) {
		if (!leg.onRoads || leg.points.length < 4) {
			return undefined;
		}
		// The first and the last point are the exact stops; the road lies between them
		for (let index = 1; index < leg.points.length - 1; index++) {
			const first = index === 1;
			points.push(leg.points[index]);
			secondsAt.push(
				(secondsAt.at(-1) ?? 0) +
					(first ? 0 : leg.secondsAt[index] - leg.secondsAt[index - 1]),
			);
			metersAt.push(
				(metersAt.at(-1) ?? 0) +
					(first ? 0 : leg.metersAt[index] - leg.metersAt[index - 1]),
			);
		}
	}
	return points.length < 2
		? undefined
		: {
				points,
				secondsAt,
				metersAt,
				onRoads: true,
				startToRoadMeters: 0,
				roadToEndMeters: 0,
			};
}

// Where the route is after the given simulated seconds; the end once they are over
export function positionAt(route: RoadRoute, seconds: number): GeoPoint {
	const { points, secondsAt } = route;
	const next = secondsAt.findIndex((at) => at > seconds);
	if (next === -1) {
		return points[points.length - 1];
	}
	if (next === 0) {
		return points[0];
	}
	const from = points[next - 1];
	const to = points[next];
	const fraction =
		(seconds - secondsAt[next - 1]) / (secondsAt[next] - secondsAt[next - 1]);
	return {
		latE7: Math.round(from.latE7 + (to.latE7 - from.latE7) * fraction),
		lonE7: Math.round(from.lonE7 + (to.lonE7 - from.lonE7) * fraction),
	};
}

// Simulated seconds the whole leg takes
export function durationOf(route: RoadRoute): number {
	return route.secondsAt[route.secondsAt.length - 1];
}

// Meters the whole leg covers
export function lengthOf(route: RoadRoute): number {
	return route.metersAt[route.metersAt.length - 1];
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Geometry
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Haversine great-circle distance between two degE7 positions
export function straightLineDistance(from: GeoPoint, to: GeoPoint): number {
	const fromLat = from.latE7 * DEG_E7_TO_RAD;
	const toLat = to.latE7 * DEG_E7_TO_RAD;
	const deltaLat = toLat - fromLat;
	const deltaLon = (to.lonE7 - from.lonE7) * DEG_E7_TO_RAD;
	const halfChord =
		Math.sin(deltaLat / 2) ** 2 +
		Math.cos(fromLat) * Math.cos(toLat) * Math.sin(deltaLon / 2) ** 2;
	return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(halfChord));
}
