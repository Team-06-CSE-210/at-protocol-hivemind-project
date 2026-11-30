"use client";

import "leaflet/dist/leaflet.css";
import { latLng, latLngBounds } from "leaflet";
import { useEffect, useRef } from "react";
import {
	Circle,
	CircleMarker,
	MapContainer,
	Polygon,
	Polyline,
	TileLayer,
	Tooltip,
	useMap,
} from "react-leaflet";
import type {
	Coverage,
	GeoPoint,
	Ride,
	Taxi,
	Zone,
} from "../../demo/autonomous_taxi/demo_events";
import type { ViewConfig } from "../view_config";

// The Leaflet map: zones (feed coverage), the taxis, and the rider's pickup and destination.
// Leaflet needs the browser, so demo_view.tsx loads this file on the client only.
// Used by: components/demo_view.tsx

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Coordinates are degrees times 10^7 (com.hivemind-network.defs#geoPoint)
const E7 = 10_000_000;

// Chart colours of the first demo: ink for zones, magenta for the rider and the serving taxi
export const MAP_COLORS = {
	ink: "#142630",
	inkSoft: "#546872",
	magenta: "#B0186E",
	taxi: "#F2B705",
	destination: "#142630",
};

// Public feeds as dashed lines, private feeds as dotted "restricted area" lines
const ZONE_DASH = { public: "7 6", private: "1 6" };

// Space around the zones when the map zooms to them, in pixels
const FIT_PADDING_PIXELS = 40;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Map
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

interface DemoMapProps {
	zones: Zone[];
	taxis: Taxi[];
	ride?: Ride;
	config: ViewConfig;
}

export default function DemoMap({ zones, taxis, ride, config }: DemoMapProps) {
	return (
		<MapContainer
			center={[...config.initialCenter]}
			zoom={config.initialZoom}
			className="demo-map"
		>
			<TileLayer url={config.tileUrl} attribution={config.tileAttribution} />
			<FitToScene zones={zones} taxis={taxis} />

			{zones.map((zone) => (
				<ZoneShape key={zone.uri} zone={zone} />
			))}

			{ride && (
				<>
					<CircleMarker
						center={toLatLng(ride.pickup)}
						radius={8}
						pathOptions={{ color: MAP_COLORS.magenta, weight: 3 }}
					>
						<Tooltip>Pickup</Tooltip>
					</CircleMarker>
					<CircleMarker
						center={toLatLng(ride.dropoff)}
						radius={8}
						pathOptions={{
							color: MAP_COLORS.destination,
							fillColor: MAP_COLORS.destination,
							fillOpacity: 0.6,
						}}
					>
						<Tooltip>Destination</Tooltip>
					</CircleMarker>
				</>
			)}

			<Course ride={ride} taxis={taxis} />

			{taxis.map((taxi) => {
				const serving = taxi.did === ride?.assignedAgent;
				return (
					<CircleMarker
						key={taxi.did}
						center={toLatLng(taxi.position)}
						radius={serving ? 10 : 8}
						pathOptions={{
							color: serving ? MAP_COLORS.magenta : "#FFFFFF",
							weight: serving ? 3 : 2,
							fillColor: MAP_COLORS.taxi,
							fillOpacity: 1,
						}}
					>
						<Tooltip>
							{taxi.displayName} ({taxi.operatorName})
						</Tooltip>
					</CircleMarker>
				);
			})}
		</MapContainer>
	);
}

// One zone: its coverage as a circle or polygon, named in a tooltip
function ZoneShape({ zone }: { zone: Zone }) {
	const pathOptions = {
		color: MAP_COLORS.inkSoft,
		weight: 1.5,
		dashArray: ZONE_DASH[zone.access],
		fillColor: MAP_COLORS.ink,
		fillOpacity: 0.04,
	};
	const tooltip = (
		<Tooltip sticky>
			{zone.displayName}: {zone.access} zone
		</Tooltip>
	);
	const { coverage } = zone;
	if (coverage.$type === "com.hivemind-network.defs#geoCircle") {
		return (
			<Circle
				center={toLatLng(coverage.center)}
				radius={coverage.radiusMeters}
				pathOptions={pathOptions}
			>
				{tooltip}
			</Circle>
		);
	}
	return (
		<Polygon
			positions={coverage.points.map(toLatLng)}
			pathOptions={pathOptions}
		>
			{tooltip}
		</Polygon>
	);
}

// The serving taxi's course: to the pickup, then with the rider to the destination. TaxiBehavior
// drives in straight lines, so a straight line is its exact course.
function Course({ ride, taxis }: { ride?: Ride; taxis: Taxi[] }) {
	const taxi = taxis.find(({ did }) => did === ride?.assignedAgent);
	if (ride === undefined || taxi === undefined || ride.phase !== "assigned") {
		return null;
	}
	const onBoard = ride.progress === "arrived" || ride.progress === "inProgress";
	const points = onBoard
		? [taxi.position, ride.dropoff]
		: [taxi.position, ride.pickup, ride.dropoff];
	return (
		<Polyline
			positions={points.map(toLatLng)}
			pathOptions={{ color: MAP_COLORS.magenta, weight: 3, dashArray: "6 6" }}
		/>
	);
}

// Zoom to the zones and taxis once they arrive; later snapshots leave the user's view alone
function FitToScene({ zones, taxis }: { zones: Zone[]; taxis: Taxi[] }) {
	const map = useMap();
	const fitted = useRef(false);
	useEffect(() => {
		if (fitted.current || zones.length === 0) {
			return;
		}
		fitted.current = true;
		const bounds = latLngBounds([]);
		for (const { coverage } of zones) {
			bounds.extend(boundsOf(coverage));
		}
		for (const { position } of taxis) {
			bounds.extend(toLatLng(position));
		}
		map.fitBounds(bounds, {
			padding: [FIT_PADDING_PIXELS, FIT_PADDING_PIXELS],
		});
	}, [map, zones, taxis]);
	return null;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export function toLatLng(point: GeoPoint): [number, number] {
	return [point.latE7 / E7, point.lonE7 / E7];
}

// The area a coverage spans; a circle's bounds come from Leaflet (toBounds takes the diameter)
function boundsOf(coverage: Coverage) {
	if (coverage.$type === "com.hivemind-network.defs#geoCircle") {
		return latLng(toLatLng(coverage.center)).toBounds(
			coverage.radiusMeters * 2,
		);
	}
	return latLngBounds(coverage.points.map(toLatLng));
}
