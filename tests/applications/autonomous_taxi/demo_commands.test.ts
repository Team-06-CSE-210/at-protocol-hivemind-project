import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DEMO_CONFIG } from "../../../demo/autonomous_taxi/config/demo_config.js";
import {
	type CommandContext,
	type CommandUser,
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
// would do it (the person's own rider, or a zone's owner), and what it changed reaches the stream.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Fixtures
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// When the coordinator's next assignment round runs, for commands that wait for it
const NEXT_ROUND = new Date("2026-11-19T12:00:10.000Z");
// The session of the person who posts the commands
const SESSION = "session-token";
// The rider of the person who sends the commands, another than the network's (RIDER)
const PERSON_RIDER = "did:plc:personrider";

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
	const allowed: [string, boolean][] = [];
	// Whether the rider's app holds the places fixed, and why the shared settings are locked
	let locked = false;
	let sharedLock: string | undefined;

	const stream = new EventStream(DEFAULT_DEMO_CONFIG, 10, {
		currency: "USD",
		monthlyFeePerAgentMinor: 0,
		includedAssignmentsPerAgent: 0,
		feePerThousandExtraAssignmentsMinor: 0,
	});
	stream.setScene({
		zones: [zone(DOWNTOWN_FEED, "public"), zone(PRIVATE_FEED, "private")],
		operators: [],
		taxis: [],
		timeScale: 10,
	});
	stream.openSession(SESSION, "Thomas", PLACES);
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
		searchAgain: async (places: RiderPlaces) => {
			asked.push(`search again from ${places.pickup.latE7}`);
			return { ended: Promise.resolve(undefined) };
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
		limits: DEFAULT_DEMO_CONFIG.commandLimits,
		onCall: (call) => calls.push(call),
		onOperatorStatus: (operator, status) => statuses.push([operator, status]),
		nextRoundAt: () => NEXT_ROUND,
		followSpeed: (timeScale) => {
			asked.push(`the coordinator follows ${timeScale}x`);
		},
		// Run at once, noting when it was due
		schedule: (key, at, run) => {
			asked.push(`${key} at ${at.toISOString()}`);
			run();
		},
		locked: () => sharedLock,
	};
	let requested = 0;
	const user: CommandUser = {
		session: SESSION,
		// A rider of its own, not the network's: the commands act on the person's
		rider: { did: PERSON_RIDER, displayName: "Thomas", app: rider },
		onRequest: () => {
			requested++;
		},
		onPlaceMoved: (place) => moved.push(place),
		onRide: () => {
			rides++;
		},
		onRiderAllowed: (zoneUri, value) => {
			allowed.push([zoneUri, value]);
			stream.setRiderAllowed(SESSION, zoneUri, value);
		},
	};
	return {
		stream,
		asked,
		requests,
		calls,
		moved,
		statuses,
		allowed,
		rides: () => rides,
		requested: () => requested,
		places: () => stream.riderPlacesOf(SESSION),
		lock: (value: boolean) => {
			locked = value;
		},
		lockShared: (reason: string | undefined) => {
			sharedLock = reason;
		},
		run: (command: unknown) => runCommand(command, context, user),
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
	const { run, places, moved } = demo();
	const point = { latE7: 327_300_000, lonE7: -1_171_600_000 };

	await run({ type: "setPickup", point });
	assert.deepEqual(places(), {
		pickup: point,
		dropoff: BALBOA_PARK,
		dropoffAddress: "El Prado, San Diego",
	});

	await run({ type: "setDropoff", point: LITTLE_ITALY });
	assert.deepEqual(places(), {
		pickup: point,
		dropoff: LITTLE_ITALY,
	});
	assert.deepEqual(moved, ["pickup", "dropoff"]);
});

test("the places stay where they are while the rider's app holds them fixed", async () => {
	const { run, places, moved, lock } = demo();

	lock(true);
	await assert.rejects(
		run({ type: "setPickup", point: BALBOA_PARK }),
		/stay where they are/,
	);
	await assert.rejects(
		run({ type: "setDropoff", point: LITTLE_ITALY }),
		/stay where they are/,
	);
	assert.deepEqual(places(), PLACES);
	assert.deepEqual(moved, []);

	// Once the ride is over
	lock(false);
	await run({ type: "setDropoff", point: LITTLE_ITALY });
	assert.deepEqual(moved, ["dropoff"]);
});

test("searching again requests the ride once more from the rider's places, and follows it", async () => {
	const { run, asked, rides } = demo();

	await run({ type: "searchAgain" });
	assert.deepEqual(asked, [`search again from ${LITTLE_ITALY.latE7}`]);
	assert.equal(rides(), 1);
});

test("a ride is requested from the rider's places, in the mode the page chose", async () => {
	const { run, requests, rides, requested } = demo();

	await run({ type: "requestRide", passengers: 3, chooseFromBest: true });
	await run({ type: "requestRide", passengers: 1 });

	assert.deepEqual(requests, [
		{ ...PLACES, passengers: 3, selectionMode: "choose", autoSelect: false },
		{ ...PLACES, passengers: 1, selectionMode: "auto", autoSelect: false },
	]);
	assert.equal(rides(), 2);
	// Each request keeps the session from going idle
	assert.equal(requested(), 2);
});

test("a ride goes from the places the page shows, also when the runner had not heard of a move", async () => {
	const { run, requests, moved, places } = demo();
	const moved_to = { latE7: 327_300_000, lonE7: -1_171_600_000 };

	await run({
		type: "requestRide",
		passengers: 1,
		pickup: moved_to,
		dropoff: BALBOA_PARK,
	});

	assert.deepEqual(
		requests.map(({ pickup, dropoff }) => [pickup, dropoff]),
		[[moved_to, BALBOA_PARK]],
	);
	// The new pickup is the person's now, with its address to be looked up; the dropoff stayed
	assert.deepEqual(moved, ["pickup"]);
	assert.deepEqual(places()?.pickup, moved_to);
});

test("while the demo is shared, its settings are locked, a person's own ride is not", async () => {
	const { run, asked, requests, lockShared } = demo();
	lockShared("Locked while 3 people use the demo, at 5x");

	for (const command of [
		{ type: "setTimeScale", timeScale: 20 },
		{ type: "setAnswerWindow", zoneUri: DOWNTOWN_FEED, answerWindowMs: 5_000 },
		{ type: "setRiderAllowed", zoneUri: PRIVATE_FEED, allowed: true },
		{ type: "setOperatorSuspended", operatorDid: OPERATOR, suspended: true },
	]) {
		await assert.rejects(run(command), /Locked while 3 people use the demo/);
	}
	assert.deepEqual(asked, []);

	await run({ type: "requestRide", passengers: 1 });
	assert.equal(requests.length, 1);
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

test("only a private zone has an allowlist, for the person's own rider", async () => {
	const { run, asked, calls, allowed, stream } = demo();

	await run({ type: "setRiderAllowed", zoneUri: PRIVATE_FEED, allowed: true });
	assert.deepEqual(asked, [`${PERSON_RIDER} on ${PRIVATE_FEED}: true`]);
	assert.deepEqual(allowed, [[PRIVATE_FEED, true]]);
	assert.equal(stream.riderMayPost(SESSION, PRIVATE_FEED), true);
	assert.deepEqual(
		calls.map(({ actor, summary }) => `${actor} ${summary}`),
		["Feed owner allowed Thomas on Campus"],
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

	await run({ type: "setTimeScale", timeScale: 20 });

	assert.deepEqual(asked, [
		`timeScale at ${NEXT_ROUND.toISOString()}`,
		"taxi 1 drives at 20",
		"taxi 2 drives at 20",
		"the coordinator follows 20x",
	]);
	// First shown waiting for the round, then in effect
	assert.deepEqual(sent, [
		{
			type: "timeScale",
			timeScale: 10,
			next: { timeScale: 20, at: NEXT_ROUND.toISOString() },
		},
		{ type: "timeScale", timeScale: 20 },
	]);
	assert.equal(stream.timeScale, 20);
});
