"use client";

import "leaflet/dist/leaflet.css";
import {
  Circle,
  CircleMarker,
  MapContainer,
  TileLayer,
  Tooltip,
} from "react-leaflet";
import type {
  GeoPoint,
  Task,
  Taxi,
  Zone,
} from "../../demo/autonomous_taxi/demo_events";

function toLatLng(point: GeoPoint): [number, number] {
  return [point.latE7 / 1e7, point.lonE7 / 1e7];
}

interface DemoMapProps {
  zones: Zone[];
  taxis: Taxi[];
  task?: Task;
}

export default function DemoMap({ zones, taxis, task }: DemoMapProps) {
  return (
    <MapContainer
      center={[32.79, -117.2]}
      zoom={12}
      style={{ height: "100%", width: "100%" }}
    >
      <TileLayer
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
      />

      {zones.map((zone) => (
        <Circle
          key={zone.id}
          center={toLatLng(zone.center)}
          radius={zone.radiusMeters}
        >
          <Tooltip>{zone.displayName}</Tooltip>
        </Circle>
      ))}

      {task && (
        <>
          <CircleMarker
            center={toLatLng(task.pickup)}
            radius={7}
            pathOptions={{ color: "green" }}
          >
            <Tooltip permanent>Pickup</Tooltip>
          </CircleMarker>
          <CircleMarker
            center={toLatLng(task.dropoff)}
            radius={7}
            pathOptions={{ color: "red" }}
          >
            <Tooltip permanent>Destination</Tooltip>
          </CircleMarker>
        </>
      )}

      {taxis.map((taxi) => (
        <CircleMarker
          key={taxi.id}
          center={toLatLng(taxi.position)}
          radius={9}
          pathOptions={{ color: "black", fillColor: "yellow", fillOpacity: 1 }}
        >
          <Tooltip>{taxi.displayName}</Tooltip>
        </CircleMarker>
      ))}
    </MapContainer>
  );
}
