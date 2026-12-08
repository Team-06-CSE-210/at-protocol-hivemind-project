import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DEMO_CONFIG } from "../../../demo/autonomous_taxi/config/demo_config.js";
import {
	type CommandContext,
	runCommand,
} from "../../../demo/autonomous_taxi/demo_commands.js";
import type {
	RiderPlaces,
	Zone,
} from "../../../demo/autonomous_taxi/demo_events.js";
import type {
	DemoCall,
	DemoNetwork,
} from "../../../demo/autonomous_taxi/demo_network.js";
import { EventStream } from "../../../demo/autonomous_taxi/event_stream.js";
import type {
	RideRequest,
	RiderApp,
} from "../../../demo/autonomous_taxi/rider_app.js";
import {
	BALBOA_PARK,
	DOWNTOWN_FEED,
	LITTLE_ITALY,
	OPERATOR,
	PRIVATE_FEED,
	RIDER,
} from "../../coordinator/fixtures.js";

// The page's commands, on a network and a rider's app that only note what they are asked: a
// command is checked against DemoConfig.commandLimits, then carried out by the participant who
// would do it, and what it changed reaches the stream.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Fixtures
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// When the coordinator's next assignment round runs, for commands that wait for it
const NEXT_ROUND = new Date("2026-11-19T12:00:10.000Z");

const PLACES: RiderPlaces = {
	pickup: LITTLE_ITALY,
	dropoff: BALBOA_PARK,
	pickupAddress: "India Street, San Diego",
	dropoffAddress: "El Prado, San Diego",
	pickupRoadside: LITTLE_ITALY,
};

function zone(uri: string, access: Zone["access"]): Zone {
	return {
		uri,
		displayName: access === "private" ? "Campus" : "Downtown",
		color: access === "private" ? "#8B5CF6" : "#E5484D",
		coverage: {
			$type: "com.hivemind-network.defs#geoCircle",
			center: LITTLE_ITALY,
			radiusMeters: 2_000,
		},
		access,
		ownerName: "Feed owner",
		answerWindowMs: 3_000,
		operatorDids: [OPERATOR],
	};
}

// A context whose network and rider's app note what they are asked, on a real stream that no
// page follows
function demo() {
	const asked: string[] = [];
	const requests: RideRequest[] = [];
	const calls: DemoCall[] = [];
	const moved: string[] = [];
	const statuses: [string, string][] = [];
	let rides = 0;
	// Whether the rider's app holds the places fixed
	let locked = false;

	const stream = new EventStream(DEFAULT_DEMO_CONFIG, PLACES, 10, {
		currency: "USD",
		monthlyFeePerAgentMinor: 0,
		includedAssignmentsPerAgent: 0,
		feePerThousandExtraAssignmentsMinor: 0,
	});
	stream.setScene({
		zones: [zone(DOWNTOWN_FEED, "public"), zone(PRIVATE_FEED, "private")],
		operators: [],
		taxis: [],
		riderPlaces: PLACES,
		timeScale: 10,
	});
	const world = {
		rider: { did: RIDER, displayName: "Rider" },
		operators: [{ did: OPERATOR, displayName: "Robotaxi Co." }],
		taxis: [1, 2].map((taxi) => ({
			behavior: {
				setTimeScale: (timeScale: number) =>
					asked.push(`taxi ${taxi} drives at ${timeScale}`),
			},
		})),
		setAnswerWindow: async (feed: string, answerWindowMs: number) => {
			asked.push(`answer window of ${feed}: ${answerWindowMs}`);
		},
		setFeedMember: async (feed: string, subject: string, allowed: boolean) => {
			asked.push(`${subject} on ${feed}: ${allowed}`);
		},
		setOperatorSuspended: async (operator: string, suspended: boolean) => {
			asked.push(`${operator} suspended: ${suspended}`);
		},
	} as unknown as DemoNetwork;
	const rider = {
		get placesLocked() {
			return locked;
		},
		waitForTaxi: (places: RiderPlaces) => {
			asked.push(`wait for a taxi from ${places.pickup.latE7}`);
		},
		stopWaiting: async () => {
			asked.push("stop waiting");
		},
		request: async (request: RideRequest) => {
			requests.push(request);
			return { ended: Promise.resolve(undefined) };
		},
		select: async (taskId: string, optionId: string) => {
			asked.push(`select ${optionId} of ${taskId}`);
		},
		cancel: async (taskId: string) => {
			asked.push(`cancel ${taskId}`);
		},
	} as unknown as RiderApp;
	const context: CommandContext = {
		world,
		stream,
		rider,
		limits: DEFAULT_DEMO_CONFIG.commandLimits,
		onCall: (call) => calls.push(call),
		onPlaceMoved: (place) => moved.push(place),
		onOperatorStatus: (operator, status) => statuses.push([operator, status]),
		onRide: () => {
			rides++;
		},
		nextRoundAt: () => NEXT_ROUND,
		// Run at once, noting when it was due
		schedule: (key, at, run) => {
			asked.push(`${key} at ${at.toISOString()}`);
			run();
		},
	};
	return {
		stream,
		asked,
		requests,
		calls,
		moved,
		statuses,
		rides: () => rides,
		lock: (value: boolean) => {
			locked = value;
		},
		run: (command: unknown) => runCommand(command, context),
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

test("what is not a command is refused with a reason", async () => {
	const { run, asked } = demo();

	await assert.rejects(run("requestRide"), /A command is a JSON object/);
	await assert.rejects(run(null), /A command is a JSON object/);
	await assert.rejects(run({ type: "flyAway" }), /Unknown command flyAway/);
	await assert.rejects(
		run({ type: "selectOption", taskId: "", optionId: "a" }),
		/taskId must be a non-empty string/,
	);
	await assert.rejects(
		run({ type: "setPickup", point: { latE7: 1.5, lonE7: 0 } }),
		/latE7 must be an integer/,
	);
	await assert.rejects(
		run({ type: "setPickup", point: { latE7: 0, lonE7: 1_900_000_000 } }),
		/lonE7 must lie between/,
	);
	assert.deepEqual(asked, []);
});

test("a number outside the config's limits is refused", async () => {
	const { run, asked, requests } = demo();
	const { passengers, timeScale, answerWindowMs } =
		DEFAULT_DEMO_CONFIG.commandLimits;

	await assert.rejects(
		run({ type: "requestRide", passengers: passengers.max + 1 }),
		/passengers must lie between/,
	);
	await assert.rejects(
		run({ type: "setTimeScale", timeScale: timeScale.min - 1 }),
		/timeScale must lie between/,
	);
	await assert.rejects(
		run({
			type: "setAnswerWindow",
			zoneUri: DOWNTOWN_FEED,
			answerWindowMs: answerWindowMs.max + 1,
		}),
		/answerWindowMs must lie between/,
	);
	assert.deepEqual(asked, []);
	assert.deepEqual(requests, []);
});

test("a moved place loses its address and both roadside points, the other keeps its address", async () => {
	const { run, stream, moved } = demo();
	const point = { latE7: 327_300_000, lonE7: -1_171_600_000 };

	await run({ type: "setPickup", point });
	assert.deepEqual(stream.riderPlaces, {
		pickup: point,
		dropoff: BALBOA_PARK,
		dropoffAddress: "El Prado, San Diego",
	});

	await run({ type: "setDropoff", point: LITTLE_ITALY });
	assert.deepEqual(stream.riderPlaces, {
		pickup: point,
		dropoff: LITTLE_ITALY,
	});
	assert.deepEqual(moved, ["pickup", "dropoff"]);
});

test("the places stay where they are while the rider's app holds them fixed", async () => {
	const { run, stream, moved, lock } = demo();

	lock(true);
	await assert.rejects(
		run({ type: "setPickup", point: BALBOA_PARK }),
		/stay where they are/,
	);
	await assert.rejects(
		run({ type: "setDropoff", point: LITTLE_ITALY }),
		/stay where they are/,
	);
	assert.deepEqual(stream.riderPlaces, PLACES);
	assert.deepEqual(moved, []);

	// Once the ride is over, or the rider stopped waiting
	lock(false);
	await run({ type: "setDropoff", point: LITTLE_ITALY });
	assert.deepEqual(moved, ["dropoff"]);
});

test("waiting for a taxi starts from the rider's places, and stops when asked", async () => {
	const { run, asked } = demo();

	await run({ type: "waitForTaxi" });
	await run({ type: "stopWaiting" });
	assert.deepEqual(asked, [
		`wait for a taxi from ${LITTLE_ITALY.latE7}`,
		"stop waiting",
	]);
});

test("a ride is requested from the rider's places, in the mode the page chose", async () => {
	const { run, requests, rides } = demo();

	await run({ type: "requestRide", passengers: 3, chooseFromBest: true });
	await run({ type: "requestRide", passengers: 1 });

	assert.deepEqual(requests, [
		{ ...PLACES, passengers: 3, selectionMode: "choose", autoSelect: false },
		{ ...PLACES, passengers: 1, selectionMode: "auto", autoSelect: false },
	]);
	assert.equal(rides(), 2);
});

test("selecting and cancelling go to the rider's app", async () => {
	const { run, asked } = demo();

	await run({ type: "selectOption", taskId: "task", optionId: "option" });
	await run({ type: "cancelRide", taskId: "task" });

	assert.deepEqual(asked, ["select option of task", "cancel task"]);
});

test("a new answer window is declared by the zone's owner and shown on the zone", async () => {
	const { run, asked, stream } = demo();

	await run({
		type: "setAnswerWindow",
		zoneUri: DOWNTOWN_FEED,
		answerWindowMs: 5_000,
	});

	assert.deepEqual(asked, [`answer window of ${DOWNTOWN_FEED}: 5000`]);
	assert.equal(stream.zoneOf(DOWNTOWN_FEED)?.answerWindowMs, 5_000);
	await assert.rejects(
		run({
			type: "setAnswerWindow",
			zoneUri: "at://nobody",
			answerWindowMs: 500,
		}),
		/No zone at:\/\/nobody in this demo/,
	);
});

test("only a private zone has an allowlist for the rider", async () => {
	const { run, asked, calls, stream } = demo();

	await run({ type: "setRiderAllowed", zoneUri: PRIVATE_FEED, allowed: true });
	assert.deepEqual(asked, [`${RIDER} on ${PRIVATE_FEED}: true`]);
	assert.equal(stream.zoneOf(PRIVATE_FEED)?.riderAllowed, true);
	assert.deepEqual(
		calls.map(({ actor, summary }) => `${actor} ${summary}`),
		["Feed owner allowed Rider on Campus"],
	);

	await assert.rejects(
		run({ type: "setRiderAllowed", zoneUri: DOWNTOWN_FEED, allowed: true }),
		/Downtown is public/,
	);
});

test("a failed payment suspends the operator, a payment makes it active again", async () => {
	const { run, asked, statuses } = demo();

	await run({
		type: "setOperatorSuspended",
		operatorDid: OPERATOR,
		suspended: true,
	});
	await run({ type: "setOperatorSuspended", operatorDid: OPERATOR });

	assert.deepEqual(asked, [
		`${OPERATOR} suspended: true`,
		`${OPERATOR} suspended: false`,
	]);
	assert.deepEqual(statuses, [
		[OPERATOR, "suspended"],
		[OPERATOR, "active"],
	]);
	await assert.rejects(
		run({ type: "setOperatorSuspended", operatorDid: "did:plc:nobody" }),
		/No operator did:plc:nobody in this demo/,
	);
});

test("a new time scale reaches every taxi at the next assignment round", async () => {
	const { run, asked, stream } = demo();
	const sent: unknown[] = [];
	const send = stream.send.bind(stream);
	stream.send = (event) => {
		sent.push(event);
		send(event);
	};

	await run({ type: "setTimeScale", timeScale: 40 });

	assert.deepEqual(asked, [
		`timeScale at ${NEXT_ROUND.toISOString()}`,
		"taxi 1 drives at 40",
		"taxi 2 drives at 40",
	]);
	// First shown waiting for the round, then in effect
	assert.deepEqual(sent, [
		{
			type: "timeScale",
			timeScale: 10,
			next: { timeScale: 40, at: NEXT_ROUND.toISOString() },
		},
		{ type: "timeScale", timeScale: 40 },
	]);
	assert.equal(stream.timeScale, 40);
});
