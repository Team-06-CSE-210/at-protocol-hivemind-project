"use client";

import "leaflet/dist/leaflet.css";
import {
	divIcon,
	type LatLngBoundsExpression,
	type LatLngExpression,
	type Map as LeafletMap,
	type Marker as LeafletMarker,
	latLng,
	latLngBounds,
	type Renderer,
	svg,
} from "leaflet";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	Circle,
	CircleMarker,
	MapContainer,
	Marker,
	Polygon,
	Polyline,
	TileLayer,
	Tooltip,
	useMap,
	useMapEvents,
} from "react-leaflet";
import type {
	CoordinatorTask,
	Coverage,
	CrowdRider,
	GeoPoint,
	MapRider,
	Ride,
	Taxi,
	TaxiStatus,
	Zone,
} from "../../demo/autonomous_taxi/demo_events";
import {
	type DemoState,
	placesLocked,
	rideUnderWay,
} from "../library/demo_state";
import { E7, METERS_PER_DEGREE } from "../library/geo_points";
import type { ViewConfig } from "../view_config";

// The Leaflet map: zones (feed coverage) in their colours, the taxis in their zone's colour (each
// operator of a zone in its own shade of it, as the runner sends them), and the rider's pickup
// and drop-off. The other riders who wait at their pickups are small squares in muted colours:
// the crowd's (simulated) in ochre, the other people's in slate, each with their name; a taxi on
// one of their rides wears an ochre ring, a taxi on the page rider's ride magenta. Other people's
// destinations are never shown. Before a ride both pins can be dragged; a click on the map itself
// moves nothing. Once the rider is on board, the rider's pin rides with the taxi; the next ride
// starts where the last one ended. A place off the road gets a roadside point, where the taxi
// stops and its course begins or ends. A place picked in the Ride tab comes into view.
// While the coordinator collects offers, a line goes from the pickup to every taxi the call names
// (as far as the search widened; for a call that names none, every taxi of the zones it went
// to): marching dashes until it answers, solid magenta for an offer, grey dots for a decline. A
// click on a taxi shows it in the Operators tab. Leaflet needs the browser, so demo_view.tsx
// loads this file on the client only.
//
// The page updates many times a second. A shape that did not move must reach Leaflet with the
// very same coordinates array as before (toLatLng, lineOf): react-leaflet then leaves it alone.
// Handed a new array, Leaflet draws the shape again, and while the map zooms that puts it out of
// step with the base map until the zoom ends. A moving taxi, its course and the lines to it do
// get new coordinates, so from the start to the end of a zoom the map is not updated at all
// (DemoMap): the taxis stand still for that moment and then show where they are.
// The map follows the size of its place on the page (FollowSize): hiding, showing or dragging the
// inspector below changes it without a window resize.
// Used by: components/demo_view.tsx

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Chart colours of the first demo: ink for the destination, magenta for the request and the
// serving taxi, offer: the dashed halo around a taxi with an offer out; ring: around a free taxi.
// crowdRider: the crowd's riders who wait at their pickups, and the ring of a taxi on any other
// rider's ride; person: the other people's riders. Both muted, so the page's own rider and the
// taxis stand out. By day, and lighter by night, when the base map is dark (globals.css has the
// same for the squares, --map-crowd-rider and --map-person). The zones and their taxis have
// colours of their own (Zone.color, Taxi.color)
interface MapColors {
	ink: string;
	magenta: string;
	offer: string;
	ring: string;
	crowdRider: string;
	person: string;
}
const DAY_COLORS: MapColors = {
	ink: "#142630",
	magenta: "#B0186E",
	offer: "#142630",
	ring: "#FFFFFF",
	crowdRider: "#B08A3E",
	person: "#6C7A8A",
};
const NIGHT_COLORS: MapColors = {
	ink: "#E3EBEF",
	magenta: "#F062B0",
	offer: "#FFFFFF",
	ring: "#10181D",
	crowdRider: "#C9A45C",
	person: "#A9B4C0",
};

// Public feeds as dashed lines, private feeds as dotted "restricted area" lines
const ZONE_DASH = { public: "7 6", private: "1 6" };

// The ring around a taxi: thin for a free taxi, solid magenta on the page rider's ride, solid
// ochre on any other rider's ride
function ringOf(status: TaxiStatus, colors: MapColors, ourRide: boolean) {
	return status === "idle" || status === "offered"
		? { color: colors.ring, weight: 2 }
		: { color: ourRide ? colors.magenta : colors.crowdRider, weight: 3 };
}
// Another rider at the pickup: a square smaller than a taxi, in its colour (globals.css)
const RIDER_SQUARE_PIXELS = 11;
const CROWD_RIDER_ICON = divIcon({
	className: "",
	html: '<span class="rider-square rider-square--crowd"></span>',
	iconSize: [RIDER_SQUARE_PIXELS, RIDER_SQUARE_PIXELS],
	iconAnchor: [RIDER_SQUARE_PIXELS / 2, RIDER_SQUARE_PIXELS / 2],
});
const PERSON_ICON = divIcon({
	className: "",
	html: '<span class="rider-square rider-square--person"></span>',
	iconSize: [RIDER_SQUARE_PIXELS, RIDER_SQUARE_PIXELS],
	iconAnchor: [RIDER_SQUARE_PIXELS / 2, RIDER_SQUARE_PIXELS / 2],
});
// A taxi with an offer out: a thin halo of few dashes, apart from the taxi, so it does not read
// as the solid ring of a taxi on the ride
const OFFER_HALO = { radius: 15, weight: 2, dashArray: "4 6" };

// The serving taxi's course: solid along the roads, dashed where it is a straight line
const ROAD_COURSE = { weight: 4, opacity: 0.85 };
const STRAIGHT_COURSE = { weight: 3, dashArray: "6 6" };
// A call for offers, from the pickup to a taxi: still open (marching dashes, globals.css),
// answered with an offer, or declined
const CALL_PENDING = {
	weight: 2,
	dashArray: "4 6",
	opacity: 0.8,
	className: "fanout-pending",
};
const CALL_OFFERED = { weight: 2.5, opacity: 0.9 };
const CALL_DECLINED = {
	color: "#8A979C",
	weight: 1.5,
	dashArray: "1 6",
	lineCap: "round" as const,
};

// The rider at the pickup (a magenta ring) and the destination (a cross-hair), as on the first demo
const PICKUP_ICON = divIcon({
	className: "",
	html: '<span class="rider-marker"></span>',
	iconSize: [26, 26],
	iconAnchor: [13, 13],
});
const DROPOFF_ICON = divIcon({
	className: "",
	html: '<span class="destination-marker"></span>',
	iconSize: [22, 22],
	iconAnchor: [11, 11],
});
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Map
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A pickup or a destination on the map: where the rider set it, and the roadside point the
// taxi stops at when that lies off the road
interface Stop {
	pin: GeoPoint;
	roadside?: GeoPoint;
}
interface Stops {
	pickup: Stop;
	dropoff: Stop;
}

// A ride's stop: the request carries the roadside point when the rider's own place lies off the
// road, and the place itself otherwise
function stopOf(riderPlace: GeoPoint | undefined, requested: GeoPoint): Stop {
	return riderPlace === undefined
		? { pin: requested }
		: { pin: riderPlace, roadside: requested };
}

interface DemoMapProps {
	state: DemoState;
	// What the coordinator does with the current ride's task
	task?: CoordinatorTask;
	focusedZone?: string;
	config: ViewConfig;
	// Night mode: the dark base map, and lighter lines on it
	dark: boolean;
	// The taxi pointed out; a new token flies to it again
	focusedTaxi?: { did: string; token: number };
	// The pickup or the destination picked in the Ride tab; a new token flies to it again
	focusedPlace?: { point: GeoPoint; token: number };
	// A click on a taxi: show what is known about it
	onSelectTaxi(did: string): void;
	onPickup(point: GeoPoint): void;
	onDropoff(point: GeoPoint): void;
}

// The map as the page uses it: while the map zooms (the wheel, or a flight to a taxi, a feed or
// a place) it is not rendered again, and once more with the newest state when the zoom ends
export default function DemoMap(props: DemoMapProps) {
	const held = useRef(false);
	const [, setTick] = useState(0);
	const onZoom = useCallback((zooming: boolean) => {
		const wasHeld = held.current;
		held.current = zooming;
		if (wasHeld && !zooming) {
			setTick((tick) => tick + 1);
		}
	}, []);
	return <HeldMap {...props} held={held} onZoom={onZoom} />;
}

interface HeldMapProps extends DemoMapProps {
	// True from the start to the end of a zoom
	held: { current: boolean };
	onZoom(zooming: boolean): void;
}

const HeldMap = memo(PlainMap, (_, next) => next.held.current);

function PlainMap({
	state,
	task,
	focusedZone,
	config,
	dark,
	focusedTaxi,
	focusedPlace,
	onSelectTaxi,
	onPickup,
	onDropoff,
	onZoom,
}: HeldMapProps) {
	const { zones, taxis, ride, riderPlaces, crowdRiders, riders } = state;
	// The layer all shapes are drawn on, kept at hand for ShapesInFlight
	const shapes = useMemo(() => svg(), []);
	const underWay = rideUnderWay(ride);
	// The pins cannot be dragged while the places are fixed
	const fixed = placesLocked(state);
	const colors = dark ? NIGHT_COLORS : DAY_COLORS;
	const suspended = new Set(
		state.operators
			.filter(({ status }) => status !== "active")
			.map(({ did }) => did),
	);
	// Where the rider set the pickup and the destination (pin), and where the taxi stops for
	// each when that lies off the road (roadside): the ride's own while it runs, the next
	// ride's otherwise
	const places: Stops | undefined =
		underWay && ride !== undefined
			? {
					pickup: stopOf(ride.riderPickup, ride.pickup),
					dropoff: stopOf(ride.riderDropoff, ride.dropoff),
				}
			: riderPlaces === undefined
				? undefined
				: {
						pickup: {
							pin: riderPlaces.pickup,
							roadside: riderPlaces.pickupRoadside,
						},
						dropoff: {
							pin: riderPlaces.dropoff,
							roadside: riderPlaces.dropoffRoadside,
						},
					};
	// The rider on board (inProgress): the rider's pin rides with the taxi
	const carrier =
		underWay && ride?.progress === "inProgress"
			? taxis.find(({ did }) => did === ride.assignedAgent)
			: undefined;
	// Larger zones first, so smaller ones lie on top and stay easy to point at
	const byArea = useMemo(
		() => [...zones].sort((a, b) => areaOf(b.coverage) - areaOf(a.coverage)),
		[zones],
	);
	// Offers are being collected for the page's request: no taxi is assigned yet
	const collecting =
		underWay &&
		task?.assignedAgent === undefined &&
		(ride?.phase === undefined ||
			ride.phase === "collecting" ||
			ride.phase === "awaitingSelection");
	// The feeds the request went to stand out only for that long: with a taxi assigned, and after
	// the ride, every zone is back in its own colour
	const matched = new Set(collecting ? (task?.dispatchedZones ?? []) : []);
	// The operators whose taxis got the call for offers: those on a feed the request went to
	const called = new Set(
		zones
			.filter(({ uri }) => matched.has(uri))
			.flatMap(({ operatorDids }) => operatorDids),
	);

	return (
		<>
			<MapContainer
				center={[...config.initialCenter]}
				zoom={config.initialZoom}
				className="demo-map"
				renderer={shapes}
			>
				{
					// Remounted with the mode: Leaflet reads a layer's attribution when it is added
				}
				{dark ? (
					<>
						<TileLayer
							key="night"
							url={config.nightTileUrl}
							attribution={config.nightTileAttribution}
							maxNativeZoom={config.nightMaxNativeZoom}
						/>
						<TileLayer
							key="night-labels"
							url={config.nightLabelsUrl}
							maxNativeZoom={config.nightMaxNativeZoom}
						/>
					</>
				) : (
					<TileLayer
						key="day"
						url={config.tileUrl}
						attribution={config.tileAttribution}
					/>
				)}
				<FlyTo
					point={taxis.find(({ did }) => did === focusedTaxi?.did)?.position}
					token={focusedTaxi?.token}
					zoom={config.taxiFocusZoom}
				/>
				<FlyTo
					point={focusedPlace?.point}
					token={focusedPlace?.token}
					zoom={config.placeFocusZoom}
				/>
				<ShapesInFlight shapes={shapes} />
				<FollowSize />
				<ZoomWatch onZoom={onZoom} />
				<FitToScene zones={zones} taxis={taxis} config={config} />
				<FitToZone
					zone={zones.find(({ uri }) => uri === focusedZone)}
					paddingPixels={config.fitPaddingPixels}
				/>

				{byArea.map((zone) => (
					<ZoneShape
						colors={colors}
						key={zone.uri}
						zone={zone}
						matched={matched.has(zone.uri)}
						focused={zone.uri === focusedZone}
					/>
				))}

				{collecting && places !== undefined && (
					<CallsForOffers
						pickup={places.pickup.roadside ?? places.pickup.pin}
						taxis={taxis.filter(({ did, operatorDid }) =>
							task?.candidates === undefined
								? called.has(operatorDid) && !suspended.has(operatorDid)
								: task.candidates.includes(did),
						)}
						task={task}
						colors={colors}
					/>
				)}

				<CrowdRiders riders={crowdRiders} taxis={taxis} />
				<PeoplesRiders riders={riders} taxis={taxis} />

				<Course ride={ride} taxis={taxis} color={colors.magenta} />
				<PointedOut
					taxi={taxis.find(({ did }) => did === focusedTaxi?.did)}
					color={colors.magenta}
				/>

				{taxis
					.filter(({ status }) => status === "offered")
					.map((taxi) => (
						<CircleMarker
							key={`${taxi.did}-offer`}
							center={toLatLng(taxi.position)}
							radius={OFFER_HALO.radius}
							interactive={false}
							pathOptions={{
								color: colors.offer,
								weight: OFFER_HALO.weight,
								dashArray: OFFER_HALO.dashArray,
								fill: false,
							}}
						/>
					))}

				{taxis.map((taxi) => {
					// On the page rider's ride while it runs; after it, on a ride of the crowd
					const ring = ringOf(
						taxi.status,
						colors,
						underWay && taxi.did === ride?.assignedAgent,
					);
					// A taxi of an operator that is not active reads no feed: faded
					const off = suspended.has(taxi.operatorDid);
					return (
						<CircleMarker
							key={taxi.did}
							center={toLatLng(taxi.position)}
							radius={taxi.status === "idle" ? 8 : 10}
							pathOptions={{
								color: ring.color,
								weight: ring.weight,
								fillColor: taxi.color,
								fillOpacity: off ? 0.3 : 1,
								opacity: off ? 0.4 : 1,
							}}
							eventHandlers={{ click: () => onSelectTaxi(taxi.did) }}
						>
							<Tooltip>
								{taxi.displayName} ({taxi.operatorName}):{" "}
								{off ? "operator suspended" : taxi.status}
							</Tooltip>
						</CircleMarker>
					);
				})}

				{places !== undefined && (
					<>
						{carrier === undefined && (
							<Roadside
								stop={places.pickup}
								label="Pickup at the roadside"
								color={colors.magenta}
							/>
						)}
						<Roadside
							stop={places.dropoff}
							label="Drop-off at the roadside"
							color={colors.ink}
						/>
						<DraggablePin
							point={carrier?.position ?? places.pickup.pin}
							icon={PICKUP_ICON}
							label={
								carrier === undefined
									? "Rider (pickup)"
									: `Rider, on board ${carrier.displayName}`
							}
							draggable={!fixed}
							onMove={onPickup}
						/>
						<DraggablePin
							point={places.dropoff.pin}
							icon={DROPOFF_ICON}
							label="Destination"
							draggable={!fixed}
							onMove={onDropoff}
						/>
					</>
				)}
			</MapContainer>
			<Legend
				colors={colors}
				zones={zones}
				crowd={state.crowd !== undefined}
				people={riders.length > 0}
			/>
		</>
	);
}

// The crowd's riders who wait at their pickups, as ochre squares; the taxi coming for one, once
// assigned, wears an ochre ring
function CrowdRiders({
	riders,
	taxis,
}: {
	riders: CrowdRider[];
	taxis: Taxi[];
}) {
	return riders.map(({ taskId, pickup, taxi }) => (
		<Marker
			key={taskId}
			position={toLatLng(pickup)}
			icon={CROWD_RIDER_ICON}
			keyboard={false}
		>
			<Tooltip>Simulated rider: {waitText(taxis, taxi)}</Tooltip>
		</Marker>
	));
}

// The other people signed in, where they wait for a taxi, as slate squares under their names;
// where they go is theirs alone
function PeoplesRiders({
	riders,
	taxis,
}: {
	riders: MapRider[];
	taxis: Taxi[];
}) {
	return riders.map(({ name, pickup, taxi }) => (
		<Marker
			key={name}
			position={toLatLng(pickup)}
			icon={PERSON_ICON}
			keyboard={false}
		>
			<Tooltip>
				{name}: {waitText(taxis, taxi)}
			</Tooltip>
		</Marker>
	));
}

// What another rider waits for: a taxi, or the one on its way
function waitText(taxis: Taxi[], taxi: string | undefined): string {
	const coming = taxis.find(({ did }) => did === taxi)?.displayName;
	return coming === undefined
		? "waiting for a taxi"
		: `${coming} is on its way`;
}

// One zone: its coverage as a circle or polygon in its colour, named in a tooltip. A zone that is
// asked for offers on the page's request is outlined in magenta, until a taxi is assigned; the
// zone the Spaces tab points out is filled
function ZoneShape({
	zone,
	colors,
	matched,
	focused,
}: {
	zone: Zone;
	colors: MapColors;
	matched: boolean;
	focused: boolean;
}) {
	const isPrivate = zone.access === "private";
	// Always a boundary line, never a solid shape: in the zone's colour, dashed or dotted by
	// access, magenta when the request went there, heavier when pointed out. Zones nest, so only
	// the one pointed out is filled; the others take no clicks inside
	const pathOptions = {
		color: matched ? colors.magenta : zone.color,
		weight: focused ? 3 : 2,
		dashArray: ZONE_DASH[zone.access],
		lineCap: "round" as const,
		fill: focused,
		fillColor: matched ? colors.magenta : zone.color,
		fillOpacity: 0.08,
	};
	const tooltip = (
		<Tooltip sticky direction="top" offset={[0, -6]} className="chart-tooltip">
			<strong>{zone.displayName}</strong>
			<br />
			{isPrivate ? "Private feed" : "Public feed"} of {zone.ownerName}
			<br />
			Taxis answer within {(zone.answerWindowMs / 1000).toFixed(1)} s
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
		<Polygon positions={lineOf(coverage.points)} pathOptions={pathOptions}>
			{tooltip}
		</Polygon>
	);
}

// Where the taxi stops for a place that lies off the road: a small ring at the roadside, joined
// to the rider's pin by the dotted way on foot
function Roadside({
	stop,
	label,
	color,
}: {
	stop: Stop;
	label: string;
	color: string;
}) {
	const { pin, roadside } = stop;
	// The same line until one of its ends moves
	const onFoot = useMemo(
		() =>
			roadside === undefined ? undefined : [toLatLng(pin), toLatLng(roadside)],
		[pin, roadside],
	);
	if (stop.roadside === undefined || onFoot === undefined) {
		return null;
	}
	return (
		<>
			<Polyline
				positions={onFoot}
				pathOptions={{ color, weight: 2, dashArray: "1 5", lineCap: "round" }}
				interactive={false}
			/>
			<CircleMarker
				center={toLatLng(stop.roadside)}
				radius={6}
				pathOptions={{ color, weight: 3, fillColor: "#FFFFFF", fillOpacity: 1 }}
			>
				<Tooltip className="chart-tooltip">{label}</Tooltip>
			</CircleMarker>
		</>
	);
}

// A pickup or drop-off pin; dragged before a ride, it moves the place for the next ride
function DraggablePin({
	point,
	icon,
	label,
	draggable,
	onMove,
}: {
	point: GeoPoint;
	icon: ReturnType<typeof divIcon>;
	label: string;
	draggable: boolean;
	onMove(point: GeoPoint): void;
}) {
	const markerRef = useRef<LeafletMarker>(null);
	return (
		<Marker
			ref={markerRef}
			position={toLatLng(point)}
			icon={icon}
			draggable={draggable}
			eventHandlers={{
				dragend: () => {
					const marker = markerRef.current;
					if (marker !== null) {
						const { lat, lng } = marker.getLatLng();
						onMove(toGeoPoint(lat, lng));
					}
				},
			}}
		>
			<Tooltip>
				{label}
				{draggable ? " (drag to move)" : ""}
			</Tooltip>
		</Marker>
	);
}

// The maps in a flight (flyToPoint, flyToArea), until they land
const flights = new WeakSet<LeafletMap>();

// Fly the map to a point, at a zoom
function flyToPoint(
	map: LeafletMap,
	point: LatLngExpression,
	zoom: number,
): void {
	flights.add(map);
	map.flyTo(point, zoom);
}

// Fly the map to an area, with space around it
function flyToArea(
	map: LeafletMap,
	area: LatLngBoundsExpression,
	paddingPixels: number,
): void {
	flights.add(map);
	map.flyToBounds(area, { padding: [paddingPixels, paddingPixels] });
}

// Keeps the shapes at their size during a flight. Leaflet draws them once, for the zoom the
// flight starts at, and enlarges that drawing with the map until the flight has landed: over a
// flight of some zoom levels a taxi grows to many times its size. So in a flight the shapes are
// drawn anew on every frame. Leaflet offers no call for that; these are the two steps it takes
// itself when a zoom ends (Renderer._onZoomEnd, Renderer._update, Leaflet 1.9)
function ShapesInFlight({ shapes }: { shapes: Renderer }) {
	const map = useMap();
	useEffect(() => {
		const renderer = shapes as unknown as {
			_onZoomEnd(): void;
			_update(): void;
		};
		const draw = () => {
			if (flights.has(map)) {
				renderer._onZoomEnd();
				renderer._update();
			}
		};
		const landed = () => flights.delete(map);
		map.on("move", draw);
		map.on("moveend", landed);
		return () => {
			map.off("move", draw);
			map.off("moveend", landed);
		};
	}, [map, shapes]);
	return null;
}

// Tells when a zoom of the map starts and ends. A flight the viewer stops by dragging the map
// ends without a zoom's end, only with the end of the drag: every move's end counts as well, and
// none comes in the middle of a zoom
function ZoomWatch({ onZoom }: { onZoom(zooming: boolean): void }) {
	useMapEvents({
		zoomstart: () => onZoom(true),
		zoomend: () => onZoom(false),
		moveend: () => onZoom(false),
	});
	return null;
}

// The calls for offers of the current request, one line per taxi that got one
function CallsForOffers({
	pickup,
	taxis,
	task,
	colors,
}: {
	pickup: GeoPoint;
	taxis: Taxi[];
	task?: CoordinatorTask;
	colors: MapColors;
}) {
	return taxis.map((taxi) => {
		const offer = task?.offers.find(({ agent }) => agent === taxi.did);
		const answer =
			offer === undefined
				? "pending"
				: offer.decision === "accept"
					? "offered"
					: "declined";
		const pathOptions =
			answer === "pending"
				? { ...CALL_PENDING, color: colors.magenta }
				: answer === "offered"
					? { ...CALL_OFFERED, color: colors.magenta }
					: CALL_DECLINED;
		// Remounted with the answer: Leaflet gives a line its class when it is added
		return (
			<Polyline
				key={`${taxi.did}-${answer}`}
				positions={[toLatLng(pickup), toLatLng(taxi.position)]}
				pathOptions={pathOptions}
				interactive={false}
			/>
		);
	});
}

// The serving taxi's course: to the pickup, then with the rider to the destination. The runner
// sends the course of each leg as the taxi drives it, along the roads or, where the route service
// did not answer, in straight lines; the map cuts off what the taxi has driven and shows the credit
// the route service asks for. Without a course from the runner, straight lines through the stops.
function Course({
	ride,
	taxis,
	color,
}: {
	ride?: Ride;
	taxis: Taxi[];
	color: string;
}) {
	const taxi = taxis.find(({ did }) => did === ride?.assignedAgent);
	// The taxi's last report (completed, failed) can come before the task's phase changes; the
	// course is over then, so no straight lines either
	const over = ride?.progress === "completed" || ride?.progress === "failed";
	if (
		ride === undefined ||
		taxi === undefined ||
		ride.phase !== "assigned" ||
		over
	) {
		return null;
	}
	const { course } = taxi;
	if (course === undefined || course.points.length < 2) {
		const onBoard =
			ride.progress === "arrived" || ride.progress === "inProgress";
		const points = onBoard
			? [taxi.position, ride.dropoff]
			: [taxi.position, ride.pickup, ride.dropoff];
		return (
			<Polyline
				positions={points.map(toLatLng)}
				pathOptions={{ ...STRAIGHT_COURSE, color }}
			/>
		);
	}
	const ahead = [
		taxi.position,
		...course.points.slice(
			nextPointOf(course.points, course.legEnd, taxi.position),
		),
	];
	// Remounted when the kind changes: Leaflet reads a layer's attribution when it is added
	return (
		<Polyline
			key={course.onRoads ? "roads" : "straight"}
			positions={ahead.map(toLatLng)}
			pathOptions={{
				...(course.onRoads ? ROAD_COURSE : STRAIGHT_COURSE),
				color,
			}}
			{...(course.attribution === undefined
				? {}
				: { attribution: course.attribution })}
		/>
	);
}

// Zoom to the zones and taxis once they arrive; later snapshots leave the user's view alone. A
// zone as large as a county would zoom out too far for the streets, so it is left out
function FitToScene({
	zones,
	taxis,
	config,
}: {
	zones: Zone[];
	taxis: Taxi[];
	config: ViewConfig;
}) {
	const map = useMap();
	const fitted = useRef(false);
	useEffect(() => {
		if (fitted.current || zones.length === 0) {
			return;
		}
		fitted.current = true;
		const bounds = latLngBounds([]);
		for (const { coverage } of zones) {
			if (areaOf(coverage) <= config.maxFitAreaSquareMeters) {
				bounds.extend(boundsOf(coverage));
			}
		}
		for (const { position } of taxis) {
			bounds.extend(toLatLng(position));
		}
		map.fitBounds(bounds, {
			padding: [config.fitPaddingPixels, config.fitPaddingPixels],
		});
	}, [map, zones, taxis, config]);
	return null;
}

// The zone the Spaces tab points out comes into view
function FitToZone({
	zone,
	paddingPixels,
}: {
	zone?: Zone;
	paddingPixels: number;
}) {
	const map = useMap();
	const uri = zone?.uri;
	const coverage = zone?.coverage;
	// Once per zone pointed out, not on every update of its declaration (a new answer window)
	// biome-ignore lint/correctness/useExhaustiveDependencies: a zone's coverage changes only with the zone
	useEffect(() => {
		if (uri !== undefined && coverage !== undefined) {
			flyToArea(map, boundsOf(coverage), paddingPixels);
		}
	}, [map, uri, paddingPixels]);
	return null;
}

// A pulsing ring around the taxi pointed out from the Operators tab; it follows the taxi
function PointedOut({ taxi, color }: { taxi?: Taxi; color: string }) {
	if (taxi === undefined) {
		return null;
	}
	return (
		<CircleMarker
			center={toLatLng(taxi.position)}
			radius={18}
			interactive={false}
			className="taxi-pointed-out"
			pathOptions={{ color, weight: 4, fill: false }}
		/>
	);
}

// A taxi or a place picked in a tab comes into view in a flight, at least as close as the given
// zoom
function FlyTo({
	point,
	token,
	zoom,
}: {
	point?: GeoPoint;
	token?: number;
	zoom: number;
}) {
	const map = useMap();
	// Once per click (token), not on every move of a taxi
	// biome-ignore lint/correctness/useExhaustiveDependencies: the point at the click is the one to fly to
	useEffect(() => {
		if (token !== undefined && point !== undefined) {
			flyToPoint(map, toLatLng(point), Math.max(map.getZoom(), zoom));
		}
	}, [map, token, zoom]);
	return null;
}

// The map as large as its place on the page. Leaflet measures its container once and again only
// when the window is resized, so it has to be told when the place itself changes: the inspector
// below is hidden, shown or dragged. Otherwise the base map and the shapes stop at the old edge.
// What is on view stays where it is; the new room is filled in
function FollowSize() {
	const map = useMap();
	useEffect(() => {
		const observer = new ResizeObserver(() => {
			map.invalidateSize({ pan: false });
		});
		observer.observe(map.getContainer());
		return () => observer.disconnect();
	}, [map]);
	return null;
}

// What the colours, the lines and the taxis' rings mean, one below the other as on the first
// demo: each zone in its colour with a taxi of it, then each line drawn as the map draws it. The
// shades of each operator are in the Operators tab. With a crowd, its riders as well, and the
// other people's while there are any
function Legend({
	colors,
	zones,
	crowd,
	people,
}: {
	colors: MapColors;
	zones: Zone[];
	crowd: boolean;
	people: boolean;
}) {
	return (
		<aside className="map-legend" aria-label="Map legend">
			{zones.map((zone) => (
				<div className="map-legend__row" key={zone.uri}>
					<LegendZone color={zone.color} dashArray={ZONE_DASH[zone.access]} />
					{zone.displayName}
				</div>
			))}
			<div className="map-legend__row">
				<LegendLine color={colors.magenta} dashArray={ZONE_DASH.public} />
				Feed asked for offers right now
			</div>
			<div className="map-legend__row">
				<LegendLine color={colors.magenta} />
				Offer / plotted course
			</div>
			<div className="map-legend__row">
				<LegendLine
					color={CALL_DECLINED.color}
					dashArray={CALL_DECLINED.dashArray}
					round
				/>
				Declined
			</div>
			<div className="map-legend__row">
				<LegendTaxi /> Free taxi
			</div>
			<div className="map-legend__row">
				<LegendTaxi halo={colors.offer} /> Taxi with an offer out
			</div>
			<div className="map-legend__row">
				<LegendTaxi ring={colors.magenta} /> Taxi on the ride
			</div>
			{people && (
				<div className="map-legend__row">
					<LegendRider fill={colors.person} ring={colors.ring} /> Another
					person, waiting
				</div>
			)}
			{crowd && (
				<div className="map-legend__row">
					<LegendRider fill={colors.crowdRider} ring={colors.ring} /> Simulated
					rider, waiting
				</div>
			)}
			{(crowd || people) && (
				<div className="map-legend__row">
					<LegendTaxi ring={colors.crowdRider} /> Taxi on another rider's ride
				</div>
			)}
		</aside>
	);
}

// A line of the map, as long as the legend's samples are wide
function LegendLine({
	color,
	dashArray,
	round,
}: {
	color: string;
	dashArray?: string;
	round?: boolean;
}) {
	return (
		<svg
			className="map-legend__sample"
			viewBox="0 0 28 10"
			width="28"
			height="10"
			aria-hidden="true"
		>
			<line
				x1="1"
				y1="5"
				x2="27"
				y2="5"
				stroke={color}
				strokeWidth="2"
				strokeDasharray={dashArray}
				strokeLinecap={round ? "round" : undefined}
			/>
		</svg>
	);
}

// A zone as the map draws it, its boundary dashed or dotted, with one of its taxis on it
function LegendZone({
	color,
	dashArray,
}: {
	color: string;
	dashArray: string;
}) {
	return (
		<svg
			className="map-legend__sample"
			viewBox="0 0 28 10"
			width="28"
			height="10"
			aria-hidden="true"
		>
			<line
				x1="1"
				y1="5"
				x2="27"
				y2="5"
				stroke={color}
				strokeWidth="2"
				strokeDasharray={dashArray}
				strokeLinecap="round"
			/>
			<circle cx="14" cy="5" r="4" fill={color} />
		</svg>
	);
}

// Another rider as the map draws one at the pickup: a square
function LegendRider({ fill, ring }: { fill: string; ring: string }) {
	return (
		<svg
			className="map-legend__sample"
			viewBox="0 0 28 18"
			width="28"
			height="18"
			aria-hidden="true"
		>
			<rect
				x={14 - RIDER_SQUARE_PIXELS / 2}
				y={9 - RIDER_SQUARE_PIXELS / 2}
				width={RIDER_SQUARE_PIXELS}
				height={RIDER_SQUARE_PIXELS}
				fill={fill}
				stroke={ring}
				strokeWidth="2"
			/>
		</svg>
	);
}

// A taxi as the map draws it: plain while free, with a dashed halo while its offer is out, with
// a solid ring on the ride
function LegendTaxi({ halo, ring }: { halo?: string; ring?: string }) {
	return (
		<svg
			className="map-legend__sample map-legend__taxi"
			viewBox="0 0 28 18"
			width="28"
			height="18"
			aria-hidden="true"
		>
			{ring === undefined ? (
				<circle cx="14" cy="9" r="4.5" />
			) : (
				<circle cx="14" cy="9" r="6" stroke={ring} strokeWidth="2.5" />
			)}
			{halo !== undefined && (
				<circle
					cx="14"
					cy="9"
					r="7.75"
					fill="none"
					stroke={halo}
					strokeWidth="1.5"
					strokeDasharray="2.6 2.6"
				/>
			)}
		</svg>
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The same point gives the same array, and the same list of points the same line, so a shape
// that did not move is not drawn again (see the top of this file)
const latLngs = new WeakMap<GeoPoint, [number, number]>();
const lines = new WeakMap<GeoPoint[], [number, number][]>();

export function toLatLng(point: GeoPoint): [number, number] {
	let made = latLngs.get(point);
	if (made === undefined) {
		made = [point.latE7 / E7, point.lonE7 / E7];
		latLngs.set(point, made);
	}
	return made;
}

function lineOf(points: GeoPoint[]): [number, number][] {
	let line = lines.get(points);
	if (line === undefined) {
		line = points.map(toLatLng);
		lines.set(points, line);
	}
	return line;
}

function toGeoPoint(lat: number, lng: number): GeoPoint {
	return { latE7: Math.round(lat * E7), lonE7: Math.round(lng * E7) };
}

// Square meters a coverage spans, enough to order zones by size
function areaOf(coverage: Coverage): number {
	if (coverage.$type === "com.hivemind-network.defs#geoCircle") {
		return Math.PI * coverage.radiusMeters ** 2;
	}
	const { points } = coverage;
	const scale = Math.cos(((points[0]?.latE7 ?? 0) / E7) * (Math.PI / 180));
	let twice = 0;
	for (let index = 0; index < points.length; index++) {
		const a = points[index];
		const b = points[(index + 1) % points.length];
		twice += (a.lonE7 * scale * b.latE7 - b.lonE7 * scale * a.latE7) / E7 / E7;
	}
	return (Math.abs(twice) / 2) * METERS_PER_DEGREE ** 2;
}

// Index of the first course point still ahead of the taxi: the end of the stretch it is on, the
// stretch of the current leg (up to legEnd) closest to it. Only that leg, as the next one may come
// back along the same roads. Distances on a flat map scaled by the latitude, enough to compare.
function nextPointOf(
	points: GeoPoint[],
	legEnd: number,
	position: GeoPoint,
): number {
	const lastIndex = Math.min(Math.max(legEnd, 1), points.length - 1);
	const scale = Math.cos((position.latE7 / E7) * (Math.PI / 180));
	const flat = ({ latE7, lonE7 }: GeoPoint) => ({
		x: lonE7 * scale,
		y: latE7,
	});
	const at = flat(position);
	let closest = 1;
	let closestDistance = Number.POSITIVE_INFINITY;
	for (let index = 1; index <= lastIndex; index++) {
		const from = flat(points[index - 1]);
		const to = flat(points[index]);
		const dx = to.x - from.x;
		const dy = to.y - from.y;
		const lengthSquared = dx * dx + dy * dy;
		const along =
			lengthSquared === 0
				? 0
				: Math.min(
						1,
						Math.max(
							0,
							((at.x - from.x) * dx + (at.y - from.y) * dy) / lengthSquared,
						),
					);
		const distance = Math.hypot(
			from.x + dx * along - at.x,
			from.y + dy * along - at.y,
		);
		if (distance < closestDistance) {
			closestDistance = distance;
			closest = index;
		}
	}
	return closest;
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
