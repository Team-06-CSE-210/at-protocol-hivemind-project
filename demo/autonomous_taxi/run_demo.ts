import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import type {
	Assignment,
	Dispatch,
	TypedObject,
} from "../../core/protocol/interfaces/internal/types.js";
import { rideTaskType } from "../../core/protocol/type_definition/task_types/taxi_ride.js";
import type { DemoEvent, GeoPoint, Task, TaskPhase } from "./demo_events.js";
import {
	TaxiBehavior,
	type TaxiFleetConfig,
} from "./simulation/taxi_behavior.js";

// D1: one ride end to end, streamed to the map (D2).
//
// SIMULATION MODE: the real TaxiBehavior drives, but this script stands in for the parts that
// do not exist yet (each marked STAND-IN with the issue that replaces it).
//
// Run from the repository root: npm run demo

// Configuration
interface Scenario {
	zone: {
		rkey: string;
		displayName: string;
		coverage: { center: GeoPoint; radiusMeters: number };
		taskTypes: string[];
		access: string;
		answerWindowMs: number;
	};
	rider: { pickup: GeoPoint; dropoff: GeoPoint; passengers: number };
}

function readJson<T>(relativePath: string): T {
	return JSON.parse(
		readFileSync(path.join(process.cwd(), relativePath), "utf8"),
	) as T;
}

const fleet = readJson<TaxiFleetConfig>(
	"demo/autonomous_taxi/config/taxi_fleet.json",
);
const scenario = readJson<Scenario>(
	"demo/autonomous_taxi/config/scenario.json",
);

const PORT = 8787;

// Event stream for the map (server-sent events)
const viewers: ServerResponse[] = [];
const sentSoFar: string[] = []; // replayed to a viewer that connects late

function send(event: DemoEvent): void {
	const message = `data: ${JSON.stringify(event)}\n\n`;
	sentSoFar.push(message);
	for (const viewer of viewers) viewer.write(message);
}

let rideStarted = false;

createServer((request, response) => {
	response.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache",
		"Access-Control-Allow-Origin": "*",
	});
	for (const message of sentSoFar) response.write(message);
	viewers.push(response);
	request.on("close", () => viewers.splice(viewers.indexOf(response), 1));

	// The ride starts when the first viewer connects, so nothing is missed
	if (!rideStarted) {
		rideStarted = true;
		runRide().then(
			() => console.log("Ride finished. Press Ctrl+C to stop."),
			(error) => console.error("The ride failed:", error),
		);
	}
}).listen(PORT);

// The fleet
const taxis = fleet.vehicles.map((vehicle) => ({
	id: vehicle.id,
	behavior: new TaxiBehavior(vehicle, {
		timeScale: fleet.timeScale,
		tickMs: fleet.tickMs,
		roadDistanceFactor: fleet.roadDistanceFactor,
		// onMove has no vehicle ID, so add it here
		onMove: (position) =>
			send({ type: "taxiMoved", taxiId: vehicle.id, position }),
	}),
}));

// One ride
const taskId = "demo-ride-1";
const { pickup, dropoff, passengers } = scenario.rider;

function sendTask(phase: TaskPhase, assignedTaxiId?: string): void {
	const task: Task = { taskId, phase, pickup, dropoff, assignedTaxiId };
	send({ type: "task", task });
	console.log(
		`Task ${taskId}: ${phase}${assignedTaxiId ? ` (${assignedTaxiId})` : ""}`,
	);
}

async function runRide(): Promise<void> {
	const request = {
		$type: "com.hivemind-network.mobility.ride#request",
		pickup,
		dropoff,
		passengers,
	} as const;

	// STAND-IN for the rider's SDK (K3, K6): the request is not written to the network yet
	sendTask("collecting");

	// STAND-IN for the coordinator (C2): the coarsened dispatch it would post in the zone
	const now = Date.now();
	const dispatch = {
		$type: "com.hivemind-network.coordinator.dispatch",
		taskId,
		payload: rideTaskType.coarsen(request) as unknown as TypedObject,
		respondBy: new Date(now + scenario.zone.answerWindowMs).toISOString(),
		createdAt: new Date(now).toISOString(),
	} as Dispatch;
	console.log(`  Dispatch posted in ${scenario.zone.displayName}`);

	// STAND-IN for agent offers (K4): ask each taxi directly
	let winner: (typeof taxis)[number] | undefined;
	let bestPickupEta = Number.POSITIVE_INFINITY;
	for (const taxi of taxis) {
		const answer = await taxi.behavior.onDispatch(dispatch);
		if (answer.decision === "decline") {
			console.log(`  ${taxi.id} declined (${answer.declineReason})`);
			continue;
		}
		const offer = rideTaskType.parseOffer(
			answer.payload,
			rideTaskType.parseRequest(request as unknown as TypedObject),
		);
		console.log(
			`  ${taxi.id} offered: pickup in ${Math.round(offer.pickupEtaSeconds / 60)} simulated min`,
		);
		if (offer.pickupEtaSeconds < bestPickupEta) {
			bestPickupEta = offer.pickupEtaSeconds;
			winner = taxi;
		}
	}

	// STAND-IN for ranking (S5): the shortest pickup time wins
	if (winner === undefined) {
		sendTask("noOffers");
		return;
	}
	const assigned = winner;
	sendTask("assigned", assigned.id);

	// STAND-IN for the signed assignment (C2, K5): built by hand, as in taxi_behavior.test.ts
	const assignment = {
		$type: "com.hivemind-network.coordinator.assignment",
		taskId,
		agent: `did:example:${assigned.id}`,
		requester: "did:example:rider",
		request: request as unknown as TypedObject,
		terms: {} as TypedObject,
		issuedAt: new Date().toISOString(),
		attestation: {},
	} as unknown as Assignment;

	await assigned.behavior.onAssignment(assignment, async (progress) => {
		console.log(`  ${assigned.id}: ${progress.status}`);
		if (progress.status === "completed") sendTask("completed", assigned.id);
		if (progress.status === "failed") sendTask("failed", assigned.id);
	});
}

// Start
send({
	type: "snapshot",
	zones: [
		{
			id: scenario.zone.rkey,
			displayName: scenario.zone.displayName,
			center: scenario.zone.coverage.center,
			radiusMeters: scenario.zone.coverage.radiusMeters,
		},
	],
	taxis: fleet.vehicles.map((vehicle) => ({
		id: vehicle.id,
		displayName: vehicle.displayName,
		position: vehicle.start,
	})),
});
console.log(
	`Waiting for a viewer on http://localhost:${PORT} (open the map, or run: curl -N http://localhost:${PORT})`,
);
