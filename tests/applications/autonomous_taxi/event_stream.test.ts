import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
	DEFAULT_DEMO_CONFIG,
	type DemoConfig,
} from "../../../demo/autonomous_taxi/config/demo_config.js";
import type {
	DemoEvent,
	ProtocolStep,
	Ride,
	RiderPlaces,
	Taxi,
} from "../../../demo/autonomous_taxi/demo_events.js";
import {
	type CommandHandler,
	EventStream,
} from "../../../demo/autonomous_taxi/event_stream.js";
import {
	BALBOA_PARK,
	LITTLE_ITALY,
	OPERATOR,
	TAXI_ONE,
} from "../../coordinator/fixtures.js";

// The runner's side of the demo page, over HTTP on this machine: a page that connects gets the
// current state as a snapshot and every event after it, and its commands get an answer.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Fixtures
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Port 0: the system picks a free one. A snapshot of two steps and two tasks, to see it cut
const CONFIG: DemoConfig = {
	...DEFAULT_DEMO_CONFIG,
	eventsPort: 0,
	maxStepsInSnapshot: 2,
	maxTasksInSnapshot: 2,
	allowedOrigins: ["http://page.test"],
};
const PLACES: RiderPlaces = { pickup: LITTLE_ITALY, dropoff: BALBOA_PARK };
const RIDE: Ride = {
	taskId: "task",
	selectionMode: "auto",
	pickup: LITTLE_ITALY,
	dropoff: BALBOA_PARK,
	passengers: 2,
	options: [],
};

function taxi(): Taxi {
	return {
		did: TAXI_ONE,
		displayName: "Taxi 1",
		operatorDid: OPERATOR,
		operatorName: "Robotaxi Co.",
		color: "#E5484D",
		model: "Test car",
		plate: "TEST 1",
		seats: 4,
		pricing: {
			currency: "USD",
			baseFareMinor: 300,
			perKilometerMinor: 150,
			perMinuteMinor: 40,
		},
		position: LITTLE_ITALY,
		status: "idle",
	};
}

// Only the id matters to the stream
function step(id: string): ProtocolStep {
	return { id } as unknown as ProtocolStep;
}

// A listening stream with one taxi, and the address it listens at
async function listening(
	t: TestContext,
	onViewer: (stream: EventStream) => void = () => {},
	onCommand: CommandHandler = async () => {},
): Promise<{ stream: EventStream; url: string }> {
	const stream = new EventStream(CONFIG, PLACES, 10, {
		currency: "USD",
		monthlyFeePerAgentMinor: 2_000,
		includedAssignmentsPerAgent: 100,
		feePerThousandExtraAssignmentsMinor: 500,
	});
	stream.setScene({
		zones: [],
		operators: [],
		taxis: [taxi()],
		riderPlaces: PLACES,
		timeScale: 10,
		routing: "Test routes",
	});
	stream.listen(() => onViewer(stream), onCommand);
	t.after(() => stream.close());
	while (stream.port === undefined) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return { stream, url: `http://127.0.0.1:${stream.port}` };
}

// Connect as a page does and read the first events of the stream
async function firstEvents(url: string, count: number): Promise<DemoEvent[]> {
	const leaving = new AbortController();
	const response = await fetch(`${url}${CONFIG.eventsPath}`, {
		signal: leaving.signal,
	});
	assert.equal(response.headers.get("content-type"), "text/event-stream");
	const reader = (response.body as ReadableStream<Uint8Array>).getReader();
	const decoder = new TextDecoder();
	let text = "";
	while (text.split("\n\n").length <= count) {
		const { value, done } = await reader.read();
		if (done) {
			break;
		}
		text += decoder.decode(value, { stream: true });
	}
	leaving.abort();
	return text
		.split("\n\n")
		.slice(0, count)
		.map((event) => JSON.parse(event.replace(/^data: /, "")) as DemoEvent);
}

async function snapshotOf(url: string) {
	const [snapshot] = await firstEvents(url, 1);
	assert.equal(snapshot.type, "snapshot");
	return snapshot as Extract<DemoEvent, { type: "snapshot" }>;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

test("a page gets the scene and the command limits as a snapshot, then every event", async (t) => {
	const { url } = await listening(t, (stream) =>
		stream.send({ type: "timeScale", timeScale: 20 }),
	);

	const [snapshot, next] = await firstEvents(url, 2);

	assert.deepEqual(snapshot, {
		type: "snapshot",
		zones: [],
		operators: [],
		billingPlan: {
			currency: "USD",
			monthlyFeePerAgentMinor: 2_000,
			includedAssignmentsPerAgent: 100,
			feePerThousandExtraAssignmentsMinor: 500,
		},
		taxis: [taxi()],
		riderPlaces: PLACES,
		tasks: [],
		steps: [],
		timeScale: 10,
		routing: "Test routes",
		limits: CONFIG.commandLimits,
	});
	assert.deepEqual(next, { type: "timeScale", timeScale: 20 });
});

test("a page that connects late starts from what the events left", async (t) => {
	const { stream, url } = await listening(t);
	const course = {
		points: [LITTLE_ITALY, BALBOA_PARK],
		onRoads: false,
		legEnd: 1,
	};
	stream.send({
		type: "taxisMoved",
		moves: [{ did: TAXI_ONE, position: BALBOA_PARK }],
	});
	stream.send({ type: "taxiStatus", did: TAXI_ONE, status: "enRoute" });
	stream.send({ type: "taxiCourse", did: TAXI_ONE, course });
	// A taxi the scene does not have: left out
	stream.send({ type: "taxiStatus", did: "did:plc:nobody", status: "idle" });
	stream.send({
		type: "riderPlaces",
		places: { ...PLACES, pickup: BALBOA_PARK },
	});
	stream.send({ type: "timeScale", timeScale: 40 });
	stream.send({
		type: "coordinatorTask",
		task: { taskId: "task", dispatchedZones: [], offers: [] },
	});

	const snapshot = await snapshotOf(url);

	assert.deepEqual(snapshot.taxis, [
		{ ...taxi(), position: BALBOA_PARK, status: "enRoute", course },
	]);
	assert.deepEqual(snapshot.riderPlaces, { ...PLACES, pickup: BALBOA_PARK });
	assert.equal(snapshot.timeScale, 40);
	assert.deepEqual(
		snapshot.tasks.map(({ taskId }) => taskId),
		["task"],
	);

	// The ride is over: its course goes
	stream.send({ type: "taxiCourse", did: TAXI_ONE });
	assert.equal((await snapshotOf(url)).taxis[0].course, undefined);
});

test("the snapshot holds the latest ride or why there is none, never both", async (t) => {
	const { stream, url } = await listening(t);

	stream.send({ type: "ride", ride: RIDE });
	stream.send({ type: "rideRefused", reason: "No road near the pickup" });
	const refused = await snapshotOf(url);
	assert.equal(refused.ride, undefined);
	assert.equal(refused.refusal, "No road near the pickup");

	stream.send({ type: "ride", ride: RIDE });
	const riding = await snapshotOf(url);
	assert.deepEqual(riding.ride, RIDE);
	assert.equal(riding.refusal, undefined);
});

test("the snapshot holds the crowd's riders who wait now", async (t) => {
	const { stream, url } = await listening(t);
	assert.equal((await snapshotOf(url)).crowdRiders, undefined);

	const waiting = { taskId: "crowd-task", pickup: LITTLE_ITALY };
	stream.send({ type: "crowdRiders", riders: [waiting] });
	stream.send({
		type: "crowdRiders",
		riders: [{ ...waiting, taxi: TAXI_ONE }],
	});
	assert.deepEqual((await snapshotOf(url)).crowdRiders, [
		{ ...waiting, taxi: TAXI_ONE },
	]);

	stream.send({ type: "crowdRiders", riders: [] });
	assert.deepEqual((await snapshotOf(url)).crowdRiders, []);
});

test("the snapshot holds only the latest steps", async (t) => {
	const { stream, url } = await listening(t);
	for (const id of ["1", "2", "3", "4", "5"]) {
		stream.send({ type: "step", step: step(id) });
	}

	const { steps } = await snapshotOf(url);

	assert.deepEqual(
		steps.map(({ id }) => id),
		["4", "5"],
	);
});

test("a command is answered with 204 once done, and with 400 and the reason when refused", async (t) => {
	const received: unknown[] = [];
	const { url } = await listening(
		t,
		() => {},
		async (command) => {
			received.push(command);
			if ((command as { type?: string }).type === "cancelRide") {
				throw new Error("No ride task under way");
			}
		},
	);
	const post = (body: string) =>
		fetch(`${url}${CONFIG.commandPath}`, { method: "POST", body });

	const done = await post(
		JSON.stringify({ type: "setTimeScale", timeScale: 20 }),
	);
	assert.equal(done.status, 204);

	const refused = await post(JSON.stringify({ type: "cancelRide" }));
	assert.equal(refused.status, 400);
	assert.equal(await refused.text(), "No ride task under way");

	const unread = await post("{ not JSON");
	assert.equal(unread.status, 400);
	assert.equal(await unread.text(), "Not JSON");

	assert.deepEqual(received, [
		{ type: "setTimeScale", timeScale: 20 },
		{ type: "cancelRide" },
	]);
});

test("every other path answers 404", async (t) => {
	const { url } = await listening(t);

	assert.equal((await fetch(`${url}/elsewhere`)).status, 404);
	// The command path takes posts only
	assert.equal((await fetch(`${url}${CONFIG.commandPath}`)).status, 404);
});

test("the snapshot holds only the latest tasks", async (t) => {
	const { stream, url } = await listening(t);
	for (const taskId of ["1", "2", "3"]) {
		stream.send({
			type: "coordinatorTask",
			task: { taskId, dispatchedZones: [], offers: [] },
		});
	}
	// An update to a task it keeps does not drop another
	stream.send({
		type: "coordinatorTask",
		task: { taskId: "3", dispatchedZones: [], offers: [], phase: "assigned" },
	});

	const { tasks } = await snapshotOf(url);

	assert.deepEqual(
		tasks.map(({ taskId }) => taskId),
		["2", "3"],
	);
});

test("a command longer than maxCommandBytes is refused with 413, counted in bytes", async (t) => {
	const received: unknown[] = [];
	const { url } = await listening(
		t,
		() => {},
		async (command) => {
			received.push(command);
		},
	);
	// Fewer characters than the limit, but each "é" is two bytes
	const text = "é".repeat(CONFIG.maxCommandBytes / 2 + 1);
	assert.ok(text.length < CONFIG.maxCommandBytes);

	const response = await fetch(`${url}${CONFIG.commandPath}`, {
		method: "POST",
		body: JSON.stringify({ type: "setPickup", text }),
	});

	assert.equal(response.status, 413);
	assert.equal(await response.text(), "Command too large");
	assert.deepEqual(received, []);
});

test("only an allowed origin gets CORS headers", async (t) => {
	const { url } = await listening(t);
	const preflight = (origin: string) =>
		fetch(`${url}${CONFIG.commandPath}`, {
			method: "OPTIONS",
			headers: { Origin: origin },
		});

	const allowed = await preflight("http://page.test");
	assert.equal(allowed.status, 204);
	assert.equal(
		allowed.headers.get("access-control-allow-origin"),
		"http://page.test",
	);

	const other = await preflight("http://elsewhere.test");
	assert.equal(other.headers.get("access-control-allow-origin"), null);
	// The page's own /runner proxy sends no Origin and needs none
	const sameOrigin = await fetch(`${url}/elsewhere`);
	assert.equal(sameOrigin.headers.get("access-control-allow-origin"), null);
});

test("taxi moves go out together, each taxi at its latest position", async (t) => {
	const { stream, url } = await listening(t);
	const events = firstEvents(url, 2);
	// Let the page connect first
	await new Promise((resolve) => setTimeout(resolve, 20));
	stream.moveTaxi(TAXI_ONE, LITTLE_ITALY);
	stream.moveTaxi(TAXI_ONE, BALBOA_PARK);

	const [, moved] = await events;
	assert.deepEqual(moved, {
		type: "taxisMoved",
		moves: [{ did: TAXI_ONE, position: BALBOA_PARK }],
	});
	assert.deepEqual((await snapshotOf(url)).taxis[0].position, BALBOA_PARK);
});

test("while the runner starts, a page sees how far it is, and the scene once it runs", async (t) => {
	const { stream, url } = await listening(t);
	stream.send({
		type: "setup",
		setup: { taxisReady: 3, taxis: 10, ridersReady: 0, riders: 5 },
	});
	assert.deepEqual((await snapshotOf(url)).setup, {
		taxisReady: 3,
		taxis: 10,
		ridersReady: 0,
		riders: 5,
	});

	const events = firstEvents(url, 3);
	await new Promise((resolve) => setTimeout(resolve, 20));
	stream.send({ type: "setup" });
	stream.resendSnapshot();
	const [, ready, again] = await events;
	assert.deepEqual(ready, { type: "setup" });
	assert.equal(again.type, "snapshot");
	assert.equal(
		(again as Extract<DemoEvent, { type: "snapshot" }>).setup,
		undefined,
	);
});
