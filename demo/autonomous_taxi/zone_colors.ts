import type { Did } from "../../core/protocol/interfaces/internal/types.js";
import type { Coverage, GeoPoint } from "./demo_events.js";
import type { DemoFeed, DemoOperator } from "./demo_network.js";
import { covers } from "./simulation/scaled_fleet.js";

// The map's colours of the taxis. Each zone has a colour (config/scenario.json), and a taxi takes
// the colour of the zone it belongs to, in its operator's shade there: the first operator that
// serves the zone (in the scenario's order) the zone's own colour, the next ones the shades of
// DemoConfig.operatorShades, a hue a little to the side and lighter or darker. So the taxis of a
// zone read as the zone's, and its operators still tell apart.
// A taxi belongs to its own zone (TaxiConfig.homeZone, the added taxis), else to the first of its
// operator's zones that covers its start, else to its operator's first zone. It keeps that zone
// and colour while it drives.
// Used by: run_demo.ts, scripts/load/load_driver.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Shades
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// How a shade differs from the zone's colour: the hue turned by hueDegrees, the lightness raised
// by lightnessPercent (HSL, negative darker)
export interface OperatorShade {
	hueDegrees: number;
	lightnessPercent: number;
}

// A taxi of an operator that follows no feed: the map's soft grey
const NO_ZONE_COLOR = "#8A979C";
// Shades stay this far from black and white, so a taxi still shows its hue
const MIN_LIGHTNESS = 15;
const MAX_LIGHTNESS = 85;

// The colour #rrggbb in a shade, as #rrggbb
export function shadeOf(color: string, shade: OperatorShade): string {
	const [hue, saturation, lightness] = hslOf(color);
	return hexOf(
		(((hue + shade.hueDegrees) % 360) + 360) % 360,
		saturation,
		Math.min(
			MAX_LIGHTNESS,
			Math.max(MIN_LIGHTNESS, lightness + shade.lightnessPercent),
		),
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Taxis
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A taxi as its colour is worked out: its operator, its own zone if it has one, and its start
export interface ColoredTaxi {
	operator: Did;
	vehicle: { homeZone?: string; start: GeoPoint };
}

// A taxi's zone (the feed's AT-URI) and colour, among these zones and operators (each with the
// feeds it follows). The shades go round if a zone has more operators than shades
export function taxiColorOf(
	feeds: readonly DemoFeed[],
	operators: readonly Pick<DemoOperator, "did" | "feeds">[],
	shades: readonly OperatorShade[],
): (taxi: ColoredTaxi) => { zone?: string; color: string } {
	const feedByUri = new Map(feeds.map((feed) => [feed.uri, feed]));
	const feedByRkey = new Map(feeds.map((feed) => [feed.rkey, feed]));
	return ({ operator, vehicle }) => {
		const own = operators.find((candidate) => candidate.did === operator);
		const operatorFeeds = (own?.feeds ?? []).flatMap((uri) => {
			const feed = feedByUri.get(uri);
			return feed === undefined ? [] : [feed];
		});
		const zone =
			(vehicle.homeZone === undefined
				? undefined
				: feedByRkey.get(vehicle.homeZone)) ??
			operatorFeeds.find(({ declaration }) =>
				covers(declaration.coverage as Coverage, vehicle.start),
			) ??
			operatorFeeds[0];
		if (zone === undefined) {
			return { color: NO_ZONE_COLOR };
		}
		// The operator's place among those that serve the zone
		const rank = operators
			.filter(({ feeds: followed }) => followed.includes(zone.uri))
			.findIndex((candidate) => candidate.did === operator);
		const shade = shades[Math.max(0, rank) % shades.length];
		return {
			zone: zone.uri,
			color: shade === undefined ? zone.color : shadeOf(zone.color, shade),
		};
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// #rrggbb as hue (degrees), saturation and lightness (percent)
function hslOf(color: string): [number, number, number] {
	const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
	if (match === null) {
		throw new Error(`Not a colour of the form #rrggbb: ${color}`);
	}
	const [red, green, blue] = match
		.slice(1)
		.map((part) => Number.parseInt(part, 16) / 255);
	const max = Math.max(red, green, blue);
	const min = Math.min(red, green, blue);
	const lightness = (max + min) / 2;
	const chroma = max - min;
	if (chroma === 0) {
		return [0, 0, lightness * 100];
	}
	const saturation = chroma / (1 - Math.abs(2 * lightness - 1));
	const hue =
		max === red
			? ((green - blue) / chroma + 6) % 6
			: max === green
				? (blue - red) / chroma + 2
				: (red - green) / chroma + 4;
	return [hue * 60, saturation * 100, lightness * 100];
}

// Hue (degrees), saturation and lightness (percent) as #rrggbb
function hexOf(hue: number, saturation: number, lightness: number): string {
	const s = saturation / 100;
	const l = lightness / 100;
	const chroma = (1 - Math.abs(2 * l - 1)) * s;
	const part = (offset: number) => {
		const k = (offset + hue / 30) % 12;
		const value = l - (chroma / 2) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
		return Math.round(value * 255)
			.toString(16)
			.padStart(2, "0");
	};
	return `#${part(0)}${part(8)}${part(4)}`.toUpperCase();
}
