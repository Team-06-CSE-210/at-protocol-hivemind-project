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
	type PageGate,
} from "../../../demo/autonomous_taxi/event_stream.js";
import {
	BALBOA_PARK,
	LITTLE_ITALY,
	OPERATOR,
	TAXI_ONE,
} from "../../coordinator/fixtures.js";

// The runner's side of the demo page, over HTTP on this machine: a page signs in, then gets the
// current state as a snapshot and every event after it, and its commands get an answer. What is
// one person's own reaches their pages only.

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
// Two people signed in, by the tokens of their sessions; a third signs in in a test
const THOMAS = "thomas-token";
const ANNA = "anna-token";
const NEW = "new-token";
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

// A listening stream with one taxi and two people signed in, its address, and what its gate
// heard: pages opening and closing, sign-ins and sign-outs
async function listening(
	t: TestContext,
	onViewer: (stream: EventStream) => void = () => {},
	onCommand: CommandHandler = async () => {},
): Promise<{
	stream: EventStream;
	url: string;
	heard: string[];
	pagesOpened: (count?: number) => Promise<void>;
}> {
	const stream = new EventStream(CONFIG, 10, {
		currency: "USD",
		rideFeePercent: 2,
	});
	stream.setScene({
		zones: [],
		operators: [],
		taxis: [taxi()],
		timeScale: 10,
		routing: "Test routes",
	});
	stream.openSession(THOMAS, "Thomas", PLACES);
	stream.openSession(ANNA, "Anna", {
		pickup: BALBOA_PARK,
		dropoff: LITTLE_ITALY,
	});
	const signedIn = new Set([THOMAS, ANNA]);
	const heard: string[] = [];
	// Pages that connected so far, and tests waiting for more
	let opened = 0;
	const waiting: Array<{ until: number; resolve: () => void }> = [];
	const pagesOpened = (count = 1) =>
		new Promise<void>((resolve) => {
			waiting.push({ until: opened + count, resolve });
		});
	const gate: PageGate = {
		has: (session) => signedIn.has(session),
		signIn: async (posted) => {
			const { name } = posted as { name: string };
			if (name === "") {
				throw Object.assign(new Error("Choose a name"), { status: 400 });
			}
			signedIn.add(NEW);
			stream.openSession(NEW, name, PLACES);
			heard.push(`signed in ${name}`);
			return { id: NEW, name };
		},
		signOut: async (session, reason) => {
			signedIn.delete(session);
			heard.push(
				`signed out ${session}${reason === undefined ? "" : `: ${reason}`}`,
			);
		},
		onPage: (session, open) => {
			heard.push(`${open ? "opened" : "closed"} ${session}`);
			if (open) {
				onViewer(stream);
				opened++;
				for (const waiter of waiting.filter(({ until }) => until <= opened)) {
					waiter.resolve();
				}
			}
		},
	};
	stream.listen(gate, onCommand);
	t.after(() => stream.close());
	while (stream.port === undefined) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return {
		stream,
		url: `http://127.0.0.1:${stream.port}`,
		heard,
		pagesOpened,
	};
}

// The cookie of a session, as the browser sends it
function cookie(session: string): Record<string, string> {
	return { cookie: `${CONFIG.sessionCookie}=${session}` };
}

// Connect as a person's page does and read the first events of the stream
async function firstEvents(
	url: string,
	count: number,
	session = THOMAS,
): Promise<DemoEvent[]> {
	const leaving = new AbortController();
	const response = await fetch(`${url}${CONFIG.eventsPath}`, {
		signal: leaving.signal,
		headers: cookie(session),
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

async function snapshotOf(url: string, session = THOMAS) {
	const [snapshot] = await firstEvents(url, 1, session);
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
			rideFeePercent: 2,
		},
		taxis: [taxi()],
		you: { name: "Thomas" },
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
	stream.sendTo(THOMAS, {
		type: "riderPlaces",
		places: { ...PLACES, pickup: BALBOA_PARK },
	});
	stream.send({ type: "timeScale", timeScale: 40 });
	stream.sendTo(THOMAS, {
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

	stream.sendTo(THOMAS, { type: "ride", ride: RIDE });
	stream.sendTo(THOMAS, {
		type: "rideRefused",
		reason: "No road near the pickup",
	});
	const refused = await snapshotOf(url);
	assert.equal(refused.ride, undefined);
	assert.equal(refused.refusal, "No road near the pickup");

	stream.sendTo(THOMAS, { type: "ride", ride: RIDE });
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
		async (command, session) => {
			received.push([command, session]);
			if ((command as { type?: string }).type === "cancelRide") {
				throw new Error("No ride task under way");
			}
		},
	);
	const post = (body: string) =>
		fetch(`${url}${CONFIG.commandPath}`, {
			method: "POST",
			body,
			headers: cookie(THOMAS),
		});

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
		[{ type: "setTimeScale", timeScale: 20 }, THOMAS],
		[{ type: "cancelRide" }, THOMAS],
	]);
});

test("the ready path answers 503 while the demo starts and 200 once it is set up, without a session", async (t) => {
	const { stream, url } = await listening(t);

	const starting = await fetch(`${url}${CONFIG.readyPath}`);
	assert.equal(starting.status, 503);
	assert.equal(await starting.text(), "starting");

	stream.markReady();
	const ready = await fetch(`${url}${CONFIG.readyPath}`);
	assert.equal(ready.status, 200);
	assert.equal(await ready.text(), "ready");
});

test("every other path answers 404", async (t) => {
	const { url } = await listening(t);

	assert.equal((await fetch(`${url}/elsewhere`)).status, 404);
	// The command path takes posts only
	assert.equal(
		(await fetch(`${url}${CONFIG.commandPath}`, { headers: cookie(THOMAS) }))
			.status,
		404,
	);
});

test("the snapshot holds only the latest tasks", async (t) => {
	const { stream, url } = await listening(t);
	for (const taskId of ["1", "2", "3"]) {
		stream.sendTo(THOMAS, {
			type: "coordinatorTask",
			task: { taskId, dispatchedZones: [], offers: [] },
		});
	}
	// An update to a task it keeps does not drop another
	stream.sendTo(THOMAS, {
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
		headers: cookie(THOMAS),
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
	const { stream, url, pagesOpened } = await listening(t);
	// The page connects first
	const open = pagesOpened();
	const events = firstEvents(url, 2);
	await open;
	stream.moveTaxi(TAXI_ONE, LITTLE_ITALY);
	stream.moveTaxi(TAXI_ONE, BALBOA_PARK);

	const [, moved] = await events;
	assert.deepEqual(moved, {
		type: "taxisMoved",
		moves: [{ did: TAXI_ONE, position: BALBOA_PARK }],
	});
	assert.deepEqual((await snapshotOf(url)).taxis[0].position, BALBOA_PARK);
});

test("an event sent once the stream is closed is dropped, not written to a closed page", async (t) => {
	const { stream, url } = await listening(t);
	const leaving = new AbortController();
	const response = await fetch(`${url}${CONFIG.eventsPath}`, {
		signal: leaving.signal,
		headers: cookie(THOMAS),
	});
	t.after(() => leaving.abort());
	assert.equal(response.status, 200);

	// The runner stops: the pages are closed, and the participants still report while they stop.
	// A write to a closed page raises an error event no one handles, which ends the process
	stream.close();
	stream.send({ type: "taxiStatus", did: TAXI_ONE, status: "idle" });
	stream.moveTaxi(TAXI_ONE, BALBOA_PARK);
	stream.resendSnapshot();
	// Past the next turns of the event loop, where such an error would be raised
	await new Promise((resolve) => setTimeout(resolve, 20));
});

test("while the runner starts, a page sees how far it is, and the scene once it runs", async (t) => {
	const { stream, url, pagesOpened } = await listening(t);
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

	const open = pagesOpened();
	const events = firstEvents(url, 3);
	await open;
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

test("a page not signed in gets 401, signs in for a cookie, and signs out", async (t) => {
	const { url, heard } = await listening(t);

	assert.equal((await fetch(`${url}${CONFIG.eventsPath}`)).status, 401);
	assert.equal(
		(await fetch(`${url}${CONFIG.commandPath}`, { method: "POST", body: "{}" }))
			.status,
		401,
	);
	assert.equal((await fetch(`${url}${CONFIG.sessionPath}`)).status, 401);
	// A cookie of no session is none
	assert.equal(
		(await fetch(`${url}${CONFIG.eventsPath}`, { headers: cookie("forged") }))
			.status,
		401,
	);

	const refused = await fetch(`${url}${CONFIG.sessionPath}`, {
		method: "POST",
		body: JSON.stringify({ name: "" }),
	});
	assert.equal(refused.status, 400);
	assert.equal(await refused.text(), "Choose a name");

	const signedIn = await fetch(`${url}${CONFIG.sessionPath}`, {
		method: "POST",
		body: JSON.stringify({ user: "hivemind", password: "", name: "Mia" }),
	});
	assert.equal(signedIn.status, 200);
	assert.deepEqual(await signedIn.json(), { name: "Mia" });
	const setCookie = signedIn.headers.get("set-cookie") ?? "";
	assert.match(setCookie, new RegExp(`^${CONFIG.sessionCookie}=${NEW}; `));
	assert.match(setCookie, /HttpOnly/);
	assert.match(setCookie, /SameSite=Strict/);

	const who = await fetch(`${url}${CONFIG.sessionPath}`, {
		headers: cookie(NEW),
	});
	assert.deepEqual(await who.json(), { name: "Mia" });

	const out = await fetch(`${url}${CONFIG.sessionPath}`, {
		method: "DELETE",
		headers: cookie(NEW),
	});
	assert.equal(out.status, 204);
	assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);
	assert.deepEqual(heard, ["signed in Mia", `signed out ${NEW}`]);
});

test("a sign-in from another tab of the browser ends the session it replaces", async (t) => {
	const { url, heard } = await listening(t);

	// Thomas's tab is open; another tab of the same browser signs in as Mia
	const signedIn = await fetch(`${url}${CONFIG.sessionPath}`, {
		method: "POST",
		body: JSON.stringify({ name: "Mia" }),
		headers: cookie(THOMAS),
	});
	assert.equal(signedIn.status, 200);
	assert.match(
		signedIn.headers.get("set-cookie") ?? "",
		new RegExp(`^${CONFIG.sessionCookie}=${NEW}; `),
	);
	// Thomas's session ends, so his tab cannot move Mia's rider
	assert.deepEqual(heard, [
		"signed in Mia",
		`signed out ${THOMAS}: Signed in again in another tab of this browser`,
	]);
	assert.equal(
		(await fetch(`${url}${CONFIG.sessionPath}`, { headers: cookie(THOMAS) }))
			.status,
		401,
	);
});

test("behind HTTPS the cookie is Secure", async (t) => {
	const { url } = await listening(t);
	const signedIn = await fetch(`${url}${CONFIG.sessionPath}`, {
		method: "POST",
		body: JSON.stringify({ name: "Mia" }),
		headers: { "x-forwarded-proto": "https" },
	});
	assert.match(signedIn.headers.get("set-cookie") ?? "", /; Secure$/);
});

test("a person's own events reach their pages only; what all share reaches every page", async (t) => {
	const { stream, url } = await listening(t);
	stream.sendTo(THOMAS, { type: "ride", ride: RIDE });
	stream.send({ type: "step", step: { id: 1 } as ProtocolStep });
	stream.sendTo(THOMAS, { type: "step", step: { id: 2 } as ProtocolStep });
	stream.sendTo(ANNA, { type: "step", step: { id: 3 } as ProtocolStep });
	// A session no one has: nothing
	stream.sendTo("nobody", { type: "ride", ride: RIDE });

	const thomas = await snapshotOf(url, THOMAS);
	const anna = await snapshotOf(url, ANNA);

	assert.deepEqual(thomas.you, { name: "Thomas" });
	assert.deepEqual(anna.you, { name: "Anna" });
	assert.deepEqual(thomas.ride, RIDE);
	assert.equal(anna.ride, undefined);
	assert.deepEqual(anna.riderPlaces.pickup, BALBOA_PARK);
	assert.deepEqual(
		thomas.steps.map(({ id }) => id),
		[1, 2],
	);
	assert.deepEqual(
		anna.steps.map(({ id }) => id),
		[1, 3],
	);
});

test("while both pages are open, a person's own event reaches only theirs", async (t) => {
	const { stream, url, pagesOpened } = await listening(t);
	const open = pagesOpened(2);
	const thomas = firstEvents(url, 3, THOMAS);
	const anna = firstEvents(url, 2, ANNA);
	await open;

	// Thomas's ride, then an event both share as a marker: Anna gets only the marker
	stream.sendTo(THOMAS, { type: "ride", ride: RIDE });
	stream.send({ type: "step", step: { id: 9 } as ProtocolStep });

	const [, ride, thomasMarker] = await thomas;
	const [, annaMarker] = await anna;
	assert.deepEqual(ride, { type: "ride", ride: RIDE });
	assert.equal(thomasMarker.type, "step");
	assert.equal(annaMarker.type, "step");
});

test("the pages of a session that ends learn why, and close", async (t) => {
	const { stream, url, heard, pagesOpened } = await listening(t);
	const open = pagesOpened();
	const events = firstEvents(url, 2);
	await open;

	stream.closeSession(THOMAS, "Signed out");

	const [, signedOut] = await events;
	assert.deepEqual(signedOut, { type: "signedOut", reason: "Signed out" });
	assert.equal(stream.riderPlacesOf(THOMAS), undefined);
	assert.ok(heard.includes(`opened ${THOMAS}`));
});

test("a speed the coordinator cannot follow is fixed for commands and new pages", async (t) => {
	const { stream, url } = await listening(t);
	assert.deepEqual(stream.limits.timeScale, { min: 1, max: 20 });
	stream.fixTimeScale(10);
	assert.deepEqual(stream.limits.timeScale, { min: 10, max: 10 });
	assert.deepEqual((await snapshotOf(url)).limits?.timeScale, {
		min: 10,
		max: 10,
	});
});

test("a private zone shows each person whether their own rider is on its allowlist", async (t) => {
	const { stream, url } = await listening(t);
	const campus = {
		uri: "at://campus",
		displayName: "Campus",
		color: "#6D4ABF",
		coverage: {
			$type: "com.hivemind-network.defs#geoCircle" as const,
			center: LITTLE_ITALY,
			radiusMeters: 1_000,
		},
		access: "private" as const,
		ownerName: "Campus owner",
		answerWindowMs: 3_000,
		operatorDids: [],
		riderAllowed: false,
	};
	stream.send({ type: "zone", zone: campus });

	stream.setRiderAllowed(THOMAS, campus.uri, true);

	assert.equal((await snapshotOf(url, THOMAS)).zones[0].riderAllowed, true);
	assert.equal((await snapshotOf(url, ANNA)).zones[0].riderAllowed, false);
	assert.equal(stream.riderMayPost(THOMAS, campus.uri), true);
	assert.equal(stream.riderMayPost(ANNA, campus.uri), false);
});
