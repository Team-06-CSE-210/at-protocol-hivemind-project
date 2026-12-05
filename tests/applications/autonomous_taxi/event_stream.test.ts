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

// Port 0: the system picks a free one. A snapshot of two steps, to see it cut
const CONFIG: DemoConfig = {
	...DEFAULT_DEMO_CONFIG,
	eventsPort: 0,
	maxStepsInSnapshot: 2,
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
	const course = { points: [LITTLE_ITALY, BALBOA_PARK], onRoads: false };
	stream.send({ type: "taxiMoved", did: TAXI_ONE, position: BALBOA_PARK });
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
