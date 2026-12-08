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
// network as the participant who would do it. Each person signed in has a rider of their own
// (CommandUser): it requests, selects, cancels and waits for a free taxi through its app, and
// cannot move its places while its app holds them fixed. A feed owner changes its zone's answer
// window or puts the person's rider on its private allowlist; the time scale changes how fast
// the taxis drive. Those settings everyone shares are locked while many people use the demo
// (context.locked). What a command may ask for comes from DemoConfig.commandLimits.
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
	// What a command may ask for (DemoConfig.commandLimits)
	limits: CommandLimits;
	// A call made on a page's behalf, as a protocol step: everyone's, or one person's own
	onCall(call: DemoCall, session?: string): void;
	// An operator's status after a simulated payment, for the page
	onOperatorStatus(operator: string, status: string): void;
	// When the coordinator's next assignment round runs (ADR-012)
	nextRoundAt(): Date;
	// A new speed took effect: the coordinator's network timings follow it (ADR-020)
	followSpeed(timeScale: number): void;
	// Run a change at the given time; a later change with the same key replaces a waiting one
	schedule(key: string, at: Date, run: () => void): void;
	// Why the settings everyone shares are locked now; none while they are not
	locked(): string | undefined;
}

// The person a command comes from: their session, their rider and what follows their commands
export interface CommandUser {
	session: string;
	rider: { did: Did; displayName: string; app: RiderApp };
	// They asked for a ride (their session is not idle)
	onRequest(): void;
	// Their pickup or dropoff moved: look up its address
	onPlaceMoved(place: "pickup" | "dropoff"): void;
	// A ride they requested: follow it to its end
	onRide(ended: Promise<unknown>): void;
	// Their rider was allowed on a private zone or taken off it
	onRiderAllowed(zoneUri: string, allowed: boolean): void;
}

// Check a posted command and carry it out; rejects with a message for the page
export async function runCommand(
	posted: unknown,
	context: CommandContext,
	user: CommandUser,
): Promise<void> {
	const command = commandOf(posted, context.limits);
	const { world, stream } = context;
	const { session } = user;
	const rider = user.rider.app;
	const places = () => {
		const own = stream.riderPlacesOf(session);
		if (own === undefined) {
			throw new Error("Sign in first");
		}
		return own;
	};
	// The settings everyone shares: not while they are locked
	const shared = () => {
		const reason = context.locked();
		if (reason !== undefined) {
			throw new Error(reason);
		}
	};
	switch (command.type) {
		case "setPickup":
		case "setDropoff": {
			// Fixed from the request until the ride ends
			if (rider.placesLocked) {
				throw new Error(
					"The pickup and destination stay where they are while a ride is requested or under way",
				);
			}
			movePlace(
				context,
				user,
				command.type === "setPickup" ? "pickup" : "dropoff",
				command.point,
			);
			return;
		}
		case "requestRide": {
			// The places as the page shows them: a move the runner has not heard of yet counts
			if (!rider.placesLocked) {
				for (const [place, point] of [
					["pickup", command.pickup],
					["dropoff", command.dropoff],
				] as const) {
					if (point !== undefined && !samePoint(point, places()[place])) {
						movePlace(context, user, place, point);
					}
				}
			}
			user.onRequest();
			const started = await rider.request({
				...places(),
				passengers: command.passengers,
				selectionMode: command.chooseFromBest ? "choose" : "auto",
				autoSelect: false,
			});
			if (started !== undefined) {
				user.onRide(started.ended);
			}
			return;
		}
		case "selectOption":
			await rider.select(command.taskId, command.optionId);
			return;
		case "cancelRide":
			await rider.cancel(command.taskId);
			return;
		case "searchAgain": {
			user.onRequest();
			const started = await rider.searchAgain(places());
			if (started !== undefined) {
				user.onRide(started.ended);
			}
			return;
		}
		case "setAnswerWindow": {
			shared();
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
			shared();
			const zone = zoneOf(context, command.zoneUri);
			if (zone.access !== "private") {
				throw new Error(`${zone.displayName} is public: every rider may post`);
			}
			await world.setFeedMember(
				command.zoneUri as AtUri,
				user.rider.did,
				command.allowed,
			);
			context.onCall(
				{
					place: "coordinator call",
					actor: zone.ownerName,
					summary: `${command.allowed ? "allowed" : "took"} ${user.rider.displayName} ${command.allowed ? "on" : "off"} ${zone.displayName}`,
				},
				session,
			);
			user.onRiderAllowed(command.zoneUri, command.allowed);
			return;
		}
		case "setOperatorSuspended": {
			shared();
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
			shared();
			changeTimeScale(context, command.timeScale);
			return;
		}
	}
}

// A new time scale from the next assignment round on, so the offers of one round all count in
// the same simulated seconds; until then the pages show it waiting. A later change replaces one
// that waits. From then on the coordinator's rounds and answer windows keep their simulated
// length too (followSpeed, ADR-020)
export function changeTimeScale(
	{ world, stream, nextRoundAt, schedule, followSpeed }: CommandContext,
	timeScale: number,
): void {
	const at = nextRoundAt();
	stream.send({
		type: "timeScale",
		timeScale: stream.timeScale,
		next: { timeScale, at: at.toISOString() },
	});
	schedule("timeScale", at, () => {
		for (const { behavior } of world.taxis) {
			behavior.setTimeScale(timeScale);
		}
		stream.send({ type: "timeScale", timeScale });
		followSpeed(timeScale);
	});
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
				...(value.pickup === undefined
					? {}
					: { pickup: pointOf(value.pickup) }),
				...(value.dropoff === undefined
					? {}
					: { dropoff: pointOf(value.dropoff) }),
			};
		case "selectOption":
			return {
				type: "selectOption",
				taskId: textOf(value.taskId, "taskId"),
				optionId: textOf(value.optionId, "optionId"),
			};
		case "cancelRide":
			return { type: "cancelRide", taskId: textOf(value.taskId, "taskId") };
		case "searchAgain":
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

// Move a person's pickup or dropoff at once, without an address; the address follows when it is
// found. The roadside points go too: the road one place is reached by depends on the other
function movePlace(
	{ stream }: CommandContext,
	user: CommandUser,
	place: "pickup" | "dropoff",
	point: GeoPoint,
): void {
	const own = stream.riderPlacesOf(user.session);
	if (own === undefined) {
		return;
	}
	const { pickup, dropoff, pickupAddress, dropoffAddress } = own;
	stream.sendTo(user.session, {
		type: "riderPlaces",
		places:
			place === "pickup"
				? {
						pickup: point,
						dropoff,
						...(dropoffAddress === undefined ? {} : { dropoffAddress }),
					}
				: {
						pickup,
						dropoff: point,
						...(pickupAddress === undefined ? {} : { pickupAddress }),
					},
	});
	user.onPlaceMoved(place);
}

function samePoint(a: GeoPoint, b: GeoPoint): boolean {
	return a.latE7 === b.latE7 && a.lonE7 === b.lonE7;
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
