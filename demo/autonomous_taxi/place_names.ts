import type { GeoPoint } from "./demo_events.js";

// The address near a point, for the rider's pickup and destination on the demo page: coordinates
// alone do not tell a viewer where the rider stands. Asked of Mapbox's Geocoding API when its
// access token is set (PlaceNamesConfig.accessTokenVariable), else of OpenStreetMap's Nominatim.
// Only for display: the protocol carries the coordinates, never the address.
// Used by: run_demo.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Coordinates are degrees times 10^7 (com.hivemind-network.defs#geoPoint)
const E7 = 10_000_000;

// https://docs.mapbox.com/api/search/geocoding/#reverse-geocoding
const MAPBOX_URL = "https://api.mapbox.com/search/geocode/v6/reverse";
// https://nominatim.org/release-docs/latest/api/Reverse/; the credit is OpenStreetMap's, which
// the map shows
const NOMINATIM_URL = "https://nominatim.openstreetmap.org/reverse";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Configuration
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Part of DemoConfig (config/demo_config.ts, placeNames)
export interface PlaceNamesConfig {
	// The environment variable (.env) with Mapbox's access token; not set: Nominatim
	readonly accessTokenVariable: string;
	// Wait between two requests to Nominatim, which its usage policy asks for
	readonly nominatimIntervalMs: number;
	// Sent with every request: public services ask for a name to contact
	readonly userAgent: string;
	// A service that has not answered by then leaves the place without an address
	readonly timeoutMs: number;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Names
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface PlaceNamer {
	// The address near the point, e.g. "3852 First Avenue, San Diego"; undefined when the service
	// knows none or does not answer
	nameOf(point: GeoPoint): Promise<string | undefined>;
}

// A namer for the environment: Mapbox with a token, Nominatim without. Failures are reported to
// onError and leave the place without a name; the access token is never part of a message.
// fetchPlace is injected so tests run without the network
export function placeNamerOf(
	config: PlaceNamesConfig,
	environment: Readonly<Record<string, string | undefined>>,
	onError: (error: unknown) => void,
	fetchPlace: typeof fetch = fetch,
): PlaceNamer {
	const accessToken = environment[config.accessTokenVariable];
	const getJson = async (url: string): Promise<unknown> => {
		const response = await fetchPlace(url, {
			headers: { "User-Agent": config.userAgent },
			signal: AbortSignal.timeout(config.timeoutMs),
		});
		if (!response.ok) {
			throw new Error(`status ${response.status}`);
		}
		return response.json();
	};
	const ask =
		accessToken === undefined || accessToken === ""
			? paced(
					(point: GeoPoint) => askNominatim(point, getJson),
					config.nominatimIntervalMs,
				)
			: (point: GeoPoint) => askMapbox(point, accessToken, getJson);
	return {
		nameOf: async (point) => {
			try {
				return await ask(point);
			} catch (error) {
				// Only the kind of failure: a fetch error can carry the request's URL
				onError(
					new Error(
						`No address for a place: ${error instanceof Error ? error.name : "error"}`,
					),
				);
				return undefined;
			}
		},
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Services
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Asks a service and reads its answer as JSON; rejects when it does not answer well
type GetJson = (url: string) => Promise<unknown>;

async function askMapbox(
	{ latE7, lonE7 }: GeoPoint,
	accessToken: string,
	getJson: GetJson,
): Promise<string | undefined> {
	const query = new URLSearchParams({
		longitude: String(lonE7 / E7),
		latitude: String(latE7 / E7),
		limit: "1",
		access_token: accessToken,
	});
	const answer = (await getJson(`${MAPBOX_URL}?${query}`)) as {
		features?: { properties?: { name?: string; place_formatted?: string } }[];
	};
	const properties = answer.features?.[0]?.properties;
	if (properties?.name === undefined) {
		return undefined;
	}
	// "San Diego, California 92103, United States": the city is enough next to the street
	const [city] = (properties.place_formatted ?? "").split(",");
	return city === "" || city === undefined
		? properties.name
		: `${properties.name}, ${city}`;
}

async function askNominatim(
	{ latE7, lonE7 }: GeoPoint,
	getJson: GetJson,
): Promise<string | undefined> {
	const query = new URLSearchParams({
		format: "jsonv2",
		lat: String(latE7 / E7),
		lon: String(lonE7 / E7),
		zoom: "18",
	});
	const answer = (await getJson(`${NOMINATIM_URL}?${query}`)) as {
		name?: string;
		address?: Record<string, string | undefined>;
	};
	const { address } = answer;
	if (address === undefined) {
		return undefined;
	}
	const street =
		address.road === undefined
			? answer.name
			: [address.house_number, address.road].filter(Boolean).join(" ");
	const area = address.suburb ?? address.city ?? address.town ?? address.county;
	const parts = [street, area].filter(
		(part): part is string => part !== undefined && part !== "",
	);
	return parts.length === 0 ? undefined : parts.join(", ");
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The same question, asked at most once per interval: each call waits its turn after the one
// before it was sent
function paced<Answer>(
	ask: (point: GeoPoint) => Promise<Answer>,
	intervalMs: number,
): (point: GeoPoint) => Promise<Answer> {
	let turn: Promise<void> = Promise.resolve();
	return (point) => {
		const mine = turn;
		turn = mine.then(
			() => new Promise((resolve) => setTimeout(resolve, intervalMs)),
		);
		return mine.then(() => ask(point));
	};
}
