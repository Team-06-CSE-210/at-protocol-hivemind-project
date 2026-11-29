"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import type {
  DemoEvent,
  Task,
  Taxi,
  Zone,
} from "../../demo/autonomous_taxi/demo_events";

// Leaflet needs the browser, so the map loads on the client only
const DemoMap = dynamic(() => import("./DemoMap"), { ssr: false });

const EVENTS_URL = "http://localhost:8787"; // the demo runner (npm run demo)

export default function DemoView() {
  const [zones, setZones] = useState<Zone[]>([]);
  const [taxis, setTaxis] = useState<Taxi[]>([]);
  const [task, setTask] = useState<Task | undefined>(undefined);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const source = new EventSource(EVENTS_URL);
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    source.onmessage = (message) => {
      const event = JSON.parse(message.data) as DemoEvent;
      if (event.type === "snapshot") {
        setZones(event.zones);
        setTaxis(event.taxis);
      }
      if (event.type === "taxiMoved") {
        setTaxis((previous) =>
          previous.map((taxi) =>
            taxi.id === event.taxiId
              ? { ...taxi, position: event.position }
              : taxi,
          ),
        );
      }
      if (event.type === "task") {
        setTask(event.task);
      }
    };
    return () => source.close();
  }, []);

  let status = "Waiting for the demo runner (npm run demo)…";
  if (connected) status = "Connected. Waiting for a ride…";
  if (task)
    status = `Ride ${task.taskId}: ${task.phase}${task.assignedTaxiId ? ` · ${task.assignedTaxiId}` : ""}`;

  return (
    <main style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      <p style={{ margin: 0, padding: "8px 12px", fontFamily: "sans-serif" }}>
        {status}
      </p>
      <div style={{ flex: 1, minHeight: 0 }}>
        <DemoMap zones={zones} taxis={taxis} task={task} />
      </div>
    </main>
  );
}
