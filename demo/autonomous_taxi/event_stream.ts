import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { DemoConfig } from "./config/demo_config.js";
import type {
	BillingPlan,
	CommandLimits,
	CoordinatorTask,
	CrowdRider,
	CrowdStats,
	DemoEvent,
	DemoSetup,
	GeoPoint,
	MapRider,
	NextTimeScale,
	Operator,
	Presence,
	ProtocolStep,
	RequestMonitorView,
	Ride,
	RiderPlaces,
	Taxi,
	Zone,
} from "./demo_events.js";

// The demo runner's side of the demo page (view/): server-sent events at config.eventsPath, which
// keep every open page current, commands the page posts as JSON to config.commandPath, and the
// session at config.sessionPath. Every page signs in first (user_sessions.ts): the session's
// token is a cookie, and a page without one gets 401 until it signs in. What all pages share
// (the zones, operators, taxis, the crowd, the time scale, who is present) goes to every page;
// what is one person's own (their places, their ride, their tasks and the protocol steps of
// those) goes to their pages only (sendTo). The stream keeps the current state, so a page that
// connects late starts from a snapshot. Taxi moves go out together, every config.moveBatchMs,
// each taxi at its latest position: a large fleet moves many times a second, and one event per
// move would keep every page redrawing.
// Used by: run_demo.ts, scripts/load/load_driver.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// What a page from one of DemoConfig.allowedOrigins may do from its origin
const CORS_METHODS = {
	"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type",
	"Access-Control-Allow-Credentials": "true",
};

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// State
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// What every page shares
interface SharedState {
	zones: Map<string, Zone>;
	operators: Operator[];
	billingPlan: BillingPlan;
	taxis: Map<string, Taxi>;
	// Steps without a task: what the rides run on (accounts, zones, settings)
	steps: ProtocolStep[];
	timeScale: number;
	nextTimeScale?: NextTimeScale;
	routing?: string;
	setup?: DemoSetup;
	crowd?: CrowdStats;
	crowdRiders?: CrowdRider[];
	monitor?: RequestMonitorView;
	presence?: Presence;
	riders?: MapRider[];
}

// What is one person's own
interface OwnState {
	name: string;
	riderPlaces: RiderPlaces;
	ride?: Ride;
	refusal?: string;
	tasks: Map<string, CoordinatorTask>;
	steps: ProtocolStep[];
	// The private zones whose owner allowed this person's rider (Zone.riderAllowed)
	allowedOn: Set<string>;
}

// The scene every snapshot starts from, set once the network runs
export interface DemoScene {
	zones: Zone[];
	operators: Operator[];
	taxis: Taxi[];
	timeScale: number;
	routing?: string;
}

// Carries out one command of a session; rejects with a message for the page when it cannot
export type CommandHandler = (
	command: unknown,
	session: string,
) => Promise<void>;

// The sessions behind the pages (user_sessions.ts)
export interface PageGate {
	// Whether a session's token is signed in
	has(session: string): boolean;
	// Sign in with the posted form: the session's token and name; rejects with an error that has
	// a status (SignInRefusal) when it cannot
	signIn(posted: unknown): Promise<{ id: string; name: string }>;
	// End a session; its pages learn the reason
	signOut(session: string, reason?: string): Promise<void>;
	// A page of the session opened or closed
	onPage(session: string, open: boolean): void;
}

// What a posted JSON body is answered with, if not 204
interface Answer {
	status: number;
	headers: Record<string, string>;
	body: string;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Stream
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Keep the state current and send each event to the pages it is for
export class EventStream {
	private readonly shared: SharedState;
	private readonly own = new Map<string, OwnState>();
	// Every open page, with its session
	private readonly viewers = new Map<ServerResponse, string>();
	private server?: Server;
	// Whether the demo is set up (markReady); config.readyPath answers by it
	private ready = false;
	// Moves since the last taxisMoved, by taxi, and the timer that sends them
	private readonly moves = new Map<string, GeoPoint>();
	private moveTimer?: ReturnType<typeof setTimeout>;

	// What a command may ask for, as the pages learn it
	private commandLimits: CommandLimits;

	// Keep the given settings; nothing listens before listen()
	constructor(
		private readonly config: DemoConfig,
		timeScale: number,
		billingPlan: BillingPlan,
	) {
		this.commandLimits = config.commandLimits;
		this.shared = {
			zones: new Map(),
			operators: [],
			billingPlan,
			taxis: new Map(),
			steps: [],
			timeScale,
		};
	}

	// A person's pickup and dropoff for their next ride
	riderPlacesOf(session: string): RiderPlaces | undefined {
		return this.own.get(session)?.riderPlaces;
	}

	// A person's latest ride
	rideOf(session: string): Ride | undefined {
		return this.own.get(session)?.ride;
	}

	// The time scale the taxis drive at now
	get timeScale(): number {
		return this.shared.timeScale;
	}

	// What a command may ask for now
	get limits(): CommandLimits {
		return this.commandLimits;
	}

	// Keep the speed where it is: commands and pages may choose no other (the coordinator's
	// timings cannot follow, ADR-020). Pages that connect from now on learn it
	fixTimeScale(timeScale: number): void {
		this.commandLimits = {
			...this.commandLimits,
			timeScale: { min: timeScale, max: timeScale },
		};
	}

	// The port the stream listens on, once it does: config.eventsPort, or for port 0 the one the
	// system chose
	get port(): number | undefined {
		const address = this.server?.address();
		return typeof address === "object" && address !== null
			? address.port
			: undefined;
	}

	// The zone with this feed declaration AT-URI
	zoneOf(uri: string): Zone | undefined {
		return this.shared.zones.get(uri);
	}

	// A taxi moved: sent with the others' moves within config.moveBatchMs
	moveTaxi(did: string, position: GeoPoint): void {
		this.moves.set(did, position);
		this.moveTimer ??= setTimeout(() => {
			this.moveTimer = undefined;
			const moves = [...this.moves].map(([taxi, at]) => ({
				did: taxi,
				position: at,
			}));
			this.moves.clear();
			this.send({ type: "taxisMoved", moves });
		}, this.config.moveBatchMs);
	}

	// Every page connected gets the current state again, e.g. once the scene is set
	resendSnapshot(): void {
		for (const [viewer, session] of this.viewers) {
			const own = this.own.get(session);
			if (own !== undefined) {
				this.write(viewer, this.snapshot(own));
			}
		}
	}

	// Set the zones, operators and taxis every snapshot starts from
	setScene(scene: DemoScene): void {
		for (const zone of scene.zones) {
			this.shared.zones.set(zone.uri, zone);
		}
		for (const taxi of scene.taxis) {
			this.shared.taxis.set(taxi.did, taxi);
		}
		this.shared.operators = scene.operators;
		this.shared.timeScale = scene.timeScale;
		if (scene.routing !== undefined) {
			this.shared.routing = scene.routing;
		}
	}

	// A person signed in: their own state, starting from these places
	openSession(session: string, name: string, riderPlaces: RiderPlaces): void {
		this.own.set(session, {
			name,
			riderPlaces,
			tasks: new Map(),
			steps: [],
			allowedOn: new Set(),
		});
	}

	// A private zone's owner allowed a person's rider, or took it off: their pages see the zone so
	setRiderAllowed(session: string, zoneUri: string, allowed: boolean): void {
		const own = this.own.get(session);
		const zone = this.shared.zones.get(zoneUri);
		if (own === undefined || zone === undefined) {
			return;
		}
		if (allowed) {
			own.allowedOn.add(zoneUri);
		} else {
			own.allowedOn.delete(zoneUri);
		}
		for (const [viewer, owner] of this.viewers) {
			if (owner === session) {
				this.write(viewer, { type: "zone", zone: this.zoneFor(own, zone) });
			}
		}
	}

	// Whether a person's rider may post to a zone: every public one, a private one if allowed
	riderMayPost(session: string, zoneUri: string): boolean {
		const zone = this.shared.zones.get(zoneUri);
		return (
			zone !== undefined &&
			(zone.access === "public" ||
				this.own.get(session)?.allowedOn.has(zoneUri) === true)
		);
	}

	// A session ended: its pages learn why and close
	closeSession(session: string, reason: string): void {
		this.own.delete(session);
		for (const [viewer, owner] of this.viewers) {
			if (owner === session) {
				this.write(viewer, { type: "signedOut", reason });
				this.viewers.delete(viewer);
				viewer.end();
			}
		}
	}

	// The demo is set up: config.readyPath answers 200 from now on
	markReady(): void {
		this.ready = true;
	}

	// Serve the events, the commands, the sessions and whether the demo is set up
	listen(gate: PageGate, onCommand: CommandHandler): void {
		const { eventsPort, eventsPath, commandPath, sessionPath, readyPath } =
			this.config;
		this.server = createServer((request, response) => {
			for (const [name, value] of Object.entries(this.corsHeaders(request))) {
				response.setHeader(name, value);
			}
			const session = this.sessionOf(request, gate);
			const path = request.url?.split("?")[0];
			if (request.method === "OPTIONS") {
				response.writeHead(204).end();
			} else if (request.method === "GET" && path === readyPath) {
				response
					.writeHead(this.ready ? 200 : 503)
					.end(this.ready ? "ready" : "starting");
			} else if (path === sessionPath) {
				this.serveSession(request, response, gate, session);
			} else if (path !== eventsPath && path !== commandPath) {
				response.writeHead(404).end();
			} else if (session === undefined) {
				response.writeHead(401).end("Sign in first");
			} else if (request.method === "GET" && path === eventsPath) {
				this.follow(request, response, session, gate);
			} else if (request.method === "POST" && path === commandPath) {
				this.posted(request, response, async (command) => {
					await onCommand(command, session);
				});
			} else {
				response.writeHead(404).end();
			}
		}).listen(eventsPort);
	}

	// CORS for a page from an allowed origin; none for any other, so its browser keeps it out
	private corsHeaders(request: IncomingMessage): Record<string, string> {
		const { origin } = request.headers;
		if (origin === undefined || !this.config.allowedOrigins.includes(origin)) {
			return {};
		}
		return {
			"Access-Control-Allow-Origin": origin,
			Vary: "Origin",
			...CORS_METHODS,
		};
	}

	// Close every stream and stop listening
	close(): void {
		clearTimeout(this.moveTimer);
		for (const viewer of this.viewers.keys()) {
			viewer.end();
		}
		// What is still sent while the participants stop reaches no page any more
		this.viewers.clear();
		this.server?.close();
	}

	// Apply an event every page shares, then send it to every page; a private zone as each
	// person's rider may use it
	send(event: DemoEvent): void {
		this.apply(event);
		// Written out once for every page; only a zone differs from person to person
		let shared: string | undefined;
		for (const [viewer, session] of this.viewers) {
			const own = this.own.get(session);
			if (event.type === "zone" && own !== undefined) {
				this.write(viewer, {
					type: "zone",
					zone: this.zoneFor(own, event.zone),
				});
				continue;
			}
			shared ??= serverSentEvent(event);
			this.writeText(viewer, shared);
		}
	}

	// A zone as one person sees it: a private one with their rider on its allowlist or not
	private zoneFor(own: OwnState, zone: Zone): Zone {
		return zone.access === "private"
			? { ...zone, riderAllowed: own.allowedOn.has(zone.uri) }
			: zone;
	}

	// Apply an event of one person's own, then send it to their pages
	sendTo(session: string, event: DemoEvent): void {
		const own = this.own.get(session);
		if (own === undefined) {
			return;
		}
		this.applyOwn(own, event);
		for (const [viewer, owner] of this.viewers) {
			if (owner === session) {
				this.write(viewer, event);
			}
		}
	}

	private apply(event: DemoEvent): void {
		const { shared } = this;
		switch (event.type) {
			case "zone":
				shared.zones.set(event.zone.uri, event.zone);
				break;
			case "operator":
				shared.operators = shared.operators.map((operator) =>
					operator.did === event.operator.did ? event.operator : operator,
				);
				break;
			case "taxisMoved":
				for (const { did, position } of event.moves) {
					const taxi = shared.taxis.get(did);
					if (taxi !== undefined) {
						taxi.position = position;
					}
				}
				break;
			case "setup":
				if (event.setup === undefined) {
					delete shared.setup;
				} else {
					shared.setup = event.setup;
				}
				break;
			case "crowd":
				shared.crowd = event.crowd;
				break;
			case "crowdRiders":
				shared.crowdRiders = event.riders;
				break;
			case "monitor":
				shared.monitor = event.monitor;
				break;
			case "presence":
				shared.presence = event.presence;
				break;
			case "riders":
				shared.riders = event.riders;
				break;
			case "taxiCourse":
			case "taxiStatus": {
				const taxi = shared.taxis.get(event.did);
				if (taxi === undefined) {
					break;
				}
				if (event.type === "taxiStatus") {
					taxi.status = event.status;
				} else if (event.course === undefined) {
					delete taxi.course;
				} else {
					taxi.course = event.course;
				}
				break;
			}
			case "step":
				this.keepStep(shared.steps, event.step);
				break;
			case "timeScale":
				shared.timeScale = event.timeScale;
				if (event.next === undefined) {
					delete shared.nextTimeScale;
				} else {
					shared.nextTimeScale = event.next;
				}
				break;
		}
	}

	private applyOwn(own: OwnState, event: DemoEvent): void {
		switch (event.type) {
			case "riderPlaces":
				own.riderPlaces = event.places;
				break;
			case "rideRefused":
				own.refusal = event.reason;
				delete own.ride;
				break;
			case "ride":
				own.ride = event.ride;
				delete own.refusal;
				break;
			case "coordinatorTask":
				own.tasks.set(event.task.taskId, event.task);
				// Oldest first (a Map keeps the order tasks arrived in): drop the oldest
				for (const taskId of own.tasks.keys()) {
					if (own.tasks.size <= this.config.maxTasksInSnapshot) {
						break;
					}
					own.tasks.delete(taskId);
				}
				break;
			case "step":
				this.keepStep(own.steps, event.step);
				break;
		}
	}

	// Keep a step, and only the latest ones
	private keepStep(steps: ProtocolStep[], step: ProtocolStep): void {
		steps.push(step);
		if (steps.length > 2 * this.config.maxStepsInSnapshot) {
			steps.splice(0, this.config.maxStepsInSnapshot);
		}
	}

	// The session of a request: the token in its cookie, if it is signed in
	private sessionOf(
		request: IncomingMessage,
		gate: PageGate,
	): string | undefined {
		const token = cookieOf(request, this.config.sessionCookie);
		return token !== undefined && gate.has(token) && this.own.has(token)
			? token
			: undefined;
	}

	// GET: who is signed in (401: no one); POST: sign in, setting the cookie; DELETE: sign out.
	// A browser holds one session, as it holds one cookie: a sign-in from another of its tabs ends
	// the session it replaces, whose pages learn why and show the sign-in, so none of them acts
	// for the new session's rider
	private serveSession(
		request: IncomingMessage,
		response: ServerResponse,
		gate: PageGate,
		session: string | undefined,
	): void {
		if (request.method === "GET") {
			const own = session === undefined ? undefined : this.own.get(session);
			if (own === undefined) {
				response.writeHead(401).end("Sign in first");
				return;
			}
			response
				.writeHead(200, { "Content-Type": "application/json" })
				.end(JSON.stringify({ name: own.name }));
		} else if (request.method === "DELETE") {
			const done = () =>
				response
					.writeHead(204, { "Set-Cookie": this.cookie(request, "", 0) })
					.end();
			if (session === undefined) {
				done();
				return;
			}
			gate.signOut(session).then(done, done);
		} else if (request.method === "POST") {
			this.posted(request, response, async (form) => {
				const { id, name } = await gate.signIn(form);
				if (session !== undefined && session !== id) {
					await gate
						.signOut(session, "Signed in again in another tab of this browser")
						.catch(() => {});
				}
				return {
					status: 200,
					headers: {
						"Content-Type": "application/json",
						"Set-Cookie": this.cookie(request, id),
					},
					body: JSON.stringify({ name }),
				};
			});
		} else {
			response.writeHead(404).end();
		}
	}

	// The session cookie: for the whole site, never for scripts, never sent along from another
	// site, and Secure behind HTTPS. Max-Age 0 removes it
	private cookie(
		request: IncomingMessage,
		token: string,
		maxAgeSeconds?: number,
	): string {
		const forwarded = request.headers["x-forwarded-proto"];
		const secure =
			typeof forwarded === "string" &&
			forwarded.split(",")[0].trim() === "https";
		return [
			`${this.config.sessionCookie}=${token}`,
			"Path=/",
			"HttpOnly",
			"SameSite=Strict",
			...(maxAgeSeconds === undefined ? [] : [`Max-Age=${maxAgeSeconds}`]),
			...(secure ? ["Secure"] : []),
		].join("; ");
	}

	// A page follows the events: first the snapshot, then every event for it
	private follow(
		request: IncomingMessage,
		response: ServerResponse,
		session: string,
		gate: PageGate,
	): void {
		// no-transform: a proxy in between (the page's rewrite, view/next.config.ts) must pass each
		// event on at once instead of compressing, which holds events back
		response.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache, no-transform",
		});
		this.write(response, this.snapshot(this.own.get(session) as OwnState));
		this.viewers.set(response, session);
		gate.onPage(session, true);
		request.on("close", () => {
			this.viewers.delete(response);
			gate.onPage(session, false);
		});
	}

	// A page posts JSON: 204 once handled, or the handler's answer; 400 with the reason if the
	// handler refuses, or the status its error names (SignInRefusal)
	private posted(
		request: IncomingMessage,
		response: ServerResponse,
		handle: (posted: unknown) => Promise<Answer | undefined>,
	): void {
		// Count bytes, not characters: a character can take up to four
		const chunks: Buffer[] = [];
		let bytes = 0;
		let tooLarge = false;
		request.on("data", (chunk: Buffer) => {
			if (tooLarge) {
				return;
			}
			bytes += chunk.length;
			if (bytes > this.config.maxCommandBytes) {
				tooLarge = true;
				response
					.writeHead(413, { Connection: "close" })
					.end("Command too large", () => request.destroy());
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => {
			if (tooLarge) {
				return;
			}
			let posted: unknown;
			try {
				posted = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {
				response.writeHead(400).end("Not JSON");
				return;
			}
			handle(posted).then(
				(answer) => {
					if (answer === undefined) {
						response.writeHead(204).end();
					} else {
						response.writeHead(answer.status, answer.headers).end(answer.body);
					}
				},
				(error: unknown) =>
					response
						.writeHead(statusOf(error))
						.end(error instanceof Error ? error.message : String(error)),
			);
		});
	}

	// The current state for one person's page as one event; only the latest steps, so it stays
	// small
	private snapshot(own: OwnState): DemoEvent {
		const { shared } = this;
		const steps = [...shared.steps, ...own.steps]
			.sort((a, b) => a.id - b.id)
			.slice(-this.config.maxStepsInSnapshot);
		return {
			type: "snapshot",
			zones: [...shared.zones.values()].map((zone) => this.zoneFor(own, zone)),
			operators: shared.operators,
			billingPlan: shared.billingPlan,
			taxis: [...shared.taxis.values()],
			you: { name: own.name },
			riderPlaces: own.riderPlaces,
			...(own.ride === undefined ? {} : { ride: own.ride }),
			...(own.refusal === undefined ? {} : { refusal: own.refusal }),
			tasks: [...own.tasks.values()],
			steps,
			timeScale: shared.timeScale,
			...(shared.nextTimeScale === undefined
				? {}
				: { nextTimeScale: shared.nextTimeScale }),
			...(shared.routing === undefined ? {} : { routing: shared.routing }),
			limits: this.commandLimits,
			...(shared.setup === undefined ? {} : { setup: shared.setup }),
			...(shared.crowd === undefined ? {} : { crowd: shared.crowd }),
			...(shared.crowdRiders === undefined
				? {}
				: { crowdRiders: shared.crowdRiders }),
			...(shared.monitor === undefined ? {} : { monitor: shared.monitor }),
			...(shared.presence === undefined ? {} : { presence: shared.presence }),
			...(shared.riders === undefined ? {} : { riders: shared.riders }),
		};
	}

	// Send one event as a server-sent event
	private write(viewer: ServerResponse, event: DemoEvent): void {
		this.writeText(viewer, serverSentEvent(event));
	}

	// A page that was closed takes nothing more: writing to it would raise an error no one
	// handles, and end the runner
	private writeText(viewer: ServerResponse, text: string): void {
		if (!viewer.writableEnded && !viewer.destroyed) {
			viewer.write(text);
		}
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// One event as the text of a server-sent event
function serverSentEvent(event: DemoEvent): string {
	return `data: ${JSON.stringify(event)}\n\n`;
}

// A cookie's value in a request, if it has one by that name
function cookieOf(request: IncomingMessage, name: string): string | undefined {
	for (const part of (request.headers.cookie ?? "").split(";")) {
		const [key, ...value] = part.trim().split("=");
		if (key === name) {
			return value.join("=");
		}
	}
	return undefined;
}

// The HTTP status an error asks for (SignInRefusal), else 400
function statusOf(error: unknown): number {
	return typeof error === "object" &&
		error !== null &&
		"status" in error &&
		typeof error.status === "number"
		? error.status
		: 400;
}
