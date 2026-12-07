import type {
	AtUri,
	Did,
} from "../../core/protocol/interfaces/internal/types.js";
import type {
	Bounds,
	CommandLimits,
	DemoCommand,
	GeoPoint,
} from "./demo_events.js";
import type { DemoCall, DemoNetwork } from "./demo_network.js";
import type { EventStream } from "./event_stream.js";
import type { RiderApp } from "./rider_app.js";

// The commands the demo page posts (demo_events.ts, DemoCommand): checked, then carried out on the
// network as the participant who would do it. The rider requests, selects, cancels and waits for
// a free taxi through its app, and cannot move its places while its app holds them fixed; a feed
// owner changes its zone's answer window or its private allowlist; the time
// scale changes how fast the taxis drive. What a command may ask for comes from
// DemoConfig.commandLimits.
// Used by: run_demo.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Latitudes reach from pole to pole and longitudes once around, in degrees times 10^7
// (com.hivemind-network.defs#geoPoint)
const LAT_E7 = { min: -900_000_000, max: 900_000_000 };
const LON_E7 = { min: -1_800_000_000, max: 1_800_000_000 };

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Commands
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface CommandContext {
	world: DemoNetwork;
	stream: EventStream;
	rider: RiderApp;
	// What a command may ask for (DemoConfig.commandLimits)
	limits: CommandLimits;
	// A call made on the page's behalf, as a protocol step
	onCall(call: DemoCall): void;
	// The rider's pickup or dropoff moved: look up its address
	onPlaceMoved(place: "pickup" | "dropoff"): void;
	// An operator's status after a simulated payment, for the page
	onOperatorStatus(operator: string, status: string): void;
	// A ride the page requested: follow it to its end
	onRide(ended: Promise<unknown>): void;
	// When the coordinator's next assignment round runs (ADR-012)
	nextRoundAt(): Date;
	// Run a change at the given time; a later change with the same key replaces a waiting one
	schedule(key: string, at: Date, run: () => void): void;
}

// Check a posted command and carry it out; rejects with a message for the page
export async function runCommand(
	posted: unknown,
	context: CommandContext,
): Promise<void> {
	const command = commandOf(posted, context.limits);
	const { world, stream, rider } = context;
	switch (command.type) {
		case "setPickup":
		case "setDropoff": {
			// Fixed from the request until the ride ends or the rider stops waiting for a taxi
			if (rider.placesLocked) {
				throw new Error(
					"The pickup and destination stay where they are while a ride is requested, under way or waiting for a taxi",
				);
			}
			// The place moves at once, without an address; the address follows when it is found
			// (the roadside points go too: the road one place is reached by depends on the other)
			const { pickup, dropoff, pickupAddress, dropoffAddress } =
				stream.riderPlaces;
			stream.send({
				type: "riderPlaces",
				places:
					command.type === "setPickup"
						? {
								pickup: command.point,
								dropoff,
								...(dropoffAddress === undefined ? {} : { dropoffAddress }),
							}
						: {
								pickup,
								dropoff: command.point,
								...(pickupAddress === undefined ? {} : { pickupAddress }),
							},
			});
			context.onPlaceMoved(command.type === "setPickup" ? "pickup" : "dropoff");
			return;
		}
		case "requestRide": {
			const started = await rider.request({
				...stream.riderPlaces,
				passengers: command.passengers,
				selectionMode: command.chooseFromBest ? "choose" : "auto",
				autoSelect: false,
			});
			if (started !== undefined) {
				context.onRide(started.ended);
			}
			return;
		}
		case "selectOption":
			await rider.select(command.taskId, command.optionId);
			return;
		case "cancelRide":
			await rider.cancel(command.taskId);
			return;
		case "waitForTaxi":
			rider.waitForTaxi(stream.riderPlaces);
			return;
		case "stopWaiting":
			await rider.stopWaiting();
			return;
		case "setAnswerWindow": {
			const zone = zoneOf(context, command.zoneUri);
			await world.setAnswerWindow(
				command.zoneUri as AtUri,
				command.answerWindowMs,
			);
			stream.send({
				type: "zone",
				zone: { ...zone, answerWindowMs: command.answerWindowMs },
			});
			return;
		}
		case "setRiderAllowed": {
			const zone = zoneOf(context, command.zoneUri);
			if (zone.access !== "private") {
				throw new Error(`${zone.displayName} is public: every rider may post`);
			}
			await world.setFeedMember(
				command.zoneUri as AtUri,
				world.rider.did as Did,
				command.allowed,
			);
			context.onCall({
				place: "coordinator call",
				actor: zone.ownerName,
				summary: `${command.allowed ? "allowed" : "took"} ${world.rider.displayName} ${command.allowed ? "on" : "off"} ${zone.displayName}`,
			});
			stream.send({
				type: "zone",
				zone: { ...zone, riderAllowed: command.allowed },
			});
			return;
		}
		case "setOperatorSuspended": {
			const operator = world.operators.find(
				({ did }) => did === command.operatorDid,
			);
			if (operator === undefined) {
				throw new Error(`No operator ${command.operatorDid} in this demo`);
			}
			await world.setOperatorSuspended(operator.did, command.suspended);
			context.onCall({
				place: "coordinator call",
				actor: "Payment service (stand-in)",
				summary: command.suspended
					? `reported a failed payment of ${operator.displayName}: suspended, and its taxis with it`
					: `reported a payment of ${operator.displayName}: active again`,
			});
			context.onOperatorStatus(
				operator.did,
				command.suspended ? "suspended" : "active",
			);
			return;
		}
		case "setTimeScale": {
			// From the next assignment round on, so the offers of one round all count in the same
			// simulated seconds; until then the page shows it waiting
			const at = context.nextRoundAt();
			const { timeScale } = command;
			stream.send({
				type: "timeScale",
				timeScale: stream.timeScale,
				next: { timeScale, at: at.toISOString() },
			});
			context.schedule("timeScale", at, () => {
				for (const { behavior } of world.taxis) {
					behavior.setTimeScale(timeScale);
				}
				stream.send({ type: "timeScale", timeScale });
			});
			return;
		}
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Checks
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The posted JSON as a command, or an error that says what is wrong with it
function commandOf(posted: unknown, limits: CommandLimits): DemoCommand {
	const value = posted as Record<string, unknown> | null;
	if (typeof value !== "object" || value === null) {
		throw new Error("A command is a JSON object");
	}
	switch (value.type) {
		case "setPickup":
		case "setDropoff":
			return { type: value.type, point: pointOf(value.point) };
		case "requestRide":
			return {
				type: "requestRide",
				passengers: integerIn(
					value.passengers,
					limits.passengers,
					"passengers",
				),
				chooseFromBest: value.chooseFromBest === true,
			};
		case "selectOption":
			return {
				type: "selectOption",
				taskId: textOf(value.taskId, "taskId"),
				optionId: textOf(value.optionId, "optionId"),
			};
		case "cancelRide":
			return { type: "cancelRide", taskId: textOf(value.taskId, "taskId") };
		case "waitForTaxi":
		case "stopWaiting":
			return { type: value.type };
		case "setAnswerWindow":
			return {
				type: "setAnswerWindow",
				zoneUri: textOf(value.zoneUri, "zoneUri"),
				answerWindowMs: integerIn(
					value.answerWindowMs,
					limits.answerWindowMs,
					"answerWindowMs",
				),
			};
		case "setRiderAllowed":
			return {
				type: "setRiderAllowed",
				zoneUri: textOf(value.zoneUri, "zoneUri"),
				allowed: value.allowed === true,
			};
		case "setOperatorSuspended":
			return {
				type: "setOperatorSuspended",
				operatorDid: textOf(value.operatorDid, "operatorDid"),
				suspended: value.suspended === true,
			};
		case "setTimeScale":
			return {
				type: "setTimeScale",
				timeScale: integerIn(value.timeScale, limits.timeScale, "timeScale"),
			};
		default:
			throw new Error(`Unknown command ${String(value.type)}`);
	}
}

function zoneOf(context: CommandContext, uri: string) {
	const zone = context.stream.zoneOf(uri);
	if (zone === undefined) {
		throw new Error(`No zone ${uri} in this demo`);
	}
	return zone;
}

// A point on the map, in degrees times 10^7
function pointOf(value: unknown): GeoPoint {
	const { latE7, lonE7 } = (value ?? {}) as Record<string, unknown>;
	return {
		latE7: integerIn(latE7, LAT_E7, "latE7"),
		lonE7: integerIn(lonE7, LON_E7, "lonE7"),
	};
}

function integerIn(value: unknown, { min, max }: Bounds, name: string): number {
	if (typeof value !== "number" || !Number.isInteger(value)) {
		throw new Error(`${name} must be an integer`);
	}
	if (value < min || value > max) {
		throw new Error(`${name} must lie between ${min} and ${max}`);
	}
	return value;
}

function textOf(value: unknown, name: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${name} must be a non-empty string`);
	}
	return value;
}
