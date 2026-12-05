"use client";

import dynamic from "next/dynamic";
import { useEffect, useReducer, useState } from "react";
import type { DemoEvent } from "../../demo/autonomous_taxi/demo_events";
import {
	applyDemoEvent,
	EMPTY_DEMO_STATE,
	taxiNameOf,
} from "../library/demo_state";
import { DEFAULT_VIEW_CONFIG } from "../view_config";
import ProtocolSteps from "./protocol_steps";
import RidePanel from "./ride_panel";

// The demo page: follows the demo runner's event stream (demo/autonomous_taxi/run_demo.ts) and
// shows it on the map, next to two panels: the ride as the rider's app sees it, and every step on
// the protocol. The browser reconnects on its own if the stream drops; the runner then sends a
// fresh snapshot.
// Used by: app/page.tsx

// Leaflet needs the browser, so the map loads on the client only
const DemoMap = dynamic(() => import("./demo_map"), { ssr: false });

export default function DemoView() {
	const [state, dispatch] = useReducer(
		(current: typeof EMPTY_DEMO_STATE, event: DemoEvent) =>
			applyDemoEvent(current, event, DEFAULT_VIEW_CONFIG.maxSteps),
		EMPTY_DEMO_STATE,
	);
	const [connected, setConnected] = useState(false);

	// Follow the event stream while the page is open
	useEffect(() => {
		const source = new EventSource(DEFAULT_VIEW_CONFIG.eventsUrl);
		source.onopen = () => setConnected(true);
		source.onerror = () => setConnected(false);
		source.onmessage = (message) =>
			dispatch(JSON.parse(message.data) as DemoEvent);
		return () => source.close();
	}, []);

	// The connection and the ride side by side, so a lost connection shows during a ride too
	const { ride } = state;
	const connection = connected
		? "Connected to the demo runner"
		: "Not connected: start it with npm run demo (reconnecting…)";
	let rideStatus =
		state.refusal === undefined ? "No ride yet" : "Ride not requested";
	if (ride !== undefined) {
		const taxi = ride.assignedAgent
			? ` · ${taxiNameOf(state, ride.assignedAgent)}`
			: "";
		rideStatus = `Ride: ${ride.phase ?? "requested"}${taxi}`;
	}

	return (
		<main className="demo-page">
			<p className="demo-status" role="status">
				<span className={connected ? "is-connected" : "is-disconnected"}>
					{connection}
				</span>
				<span>{rideStatus}</span>
			</p>
			<div className="demo-workspace">
				<div className="demo-map-area">
					<DemoMap
						zones={state.zones}
						taxis={state.taxis}
						ride={ride}
						config={DEFAULT_VIEW_CONFIG}
					/>
				</div>
				<aside className="demo-sidebar">
					<section aria-labelledby="rider-heading">
						<h2 id="rider-heading">Rider app</h2>
						<p className="panel-note">
							What the rider's task handle reads from the task space.
						</p>
						<RidePanel
							ride={ride}
							refusal={state.refusal}
							nameOf={(did) => taxiNameOf(state, did)}
						/>
					</section>
					<section
						className="demo-steps-section"
						aria-labelledby="protocol-heading"
					>
						<h2 id="protocol-heading">On the protocol</h2>
						<p className="panel-note">
							Every record and call, the task's timings and any broken rule,
							from the coordinator's protocol log. Only the demo sees all of it.
						</p>
						<p
							className={
								state.anomalies > 0 ? "anomaly-count is-bad" : "anomaly-count"
							}
						>
							{state.anomalies === 0
								? "No anomalies"
								: `${state.anomalies} anomal${state.anomalies === 1 ? "y" : "ies"}`}
						</p>
						<ProtocolSteps steps={state.steps} />
					</section>
				</aside>
			</div>
		</main>
	);
}
