import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { DemoConfig } from "./config/demo_config.js";
import type {
	BillingPlan,
	CoordinatorTask,
	CrowdRider,
	CrowdStats,
	DemoEvent,
	DemoSetup,
	GeoPoint,
	NextTimeScale,
	Operator,
	ProtocolStep,
	Ride,
	RiderPlaces,
	RiderWaiting,
	Taxi,
	Zone,
} from "./demo_events.js";

// The demo runner's side of the demo page (view/): server-sent events at config.eventsPath, which
// keep every open page current, and commands the page posts as JSON to config.commandPath. The
// stream keeps the current state, so a page that connects late starts from a snapshot. Taxi moves
// go out together, every config.moveBatchMs, each taxi at its latest position: a large fleet moves
// many times a second, and one event per move would keep every page redrawing.
// Used by: run_demo.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// What a page from one of DemoConfig.allowedOrigins may do from its origin
const CORS_METHODS = {
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type",
};

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// State
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// What a page that connects now needs
interface DemoState {
	zones: Map<string, Zone>;
	operators: Operator[];
	billingPlan: BillingPlan;
	taxis: Map<string, Taxi>;
	riderPlaces: RiderPlaces;
	ride?: Ride;
	refusal?: string;
	waiting?: RiderWaiting;
	tasks: Map<string, CoordinatorTask>;
	steps: ProtocolStep[];
	timeScale: number;
	nextTimeScale?: NextTimeScale;
	routing?: string;
	setup?: DemoSetup;
	crowd?: CrowdStats;
	crowdRiders?: CrowdRider[];
}

// The scene every snapshot starts from, set once the network runs
export interface DemoScene {
	zones: Zone[];
	operators: Operator[];
	taxis: Taxi[];
	riderPlaces: RiderPlaces;
	timeScale: number;
	routing?: string;
}

// Carries out one command; rejects with a message for the page when it cannot
export type CommandHandler = (command: unknown) => Promise<void>;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Stream
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Keep the state current and send each event to every connected page
export class EventStream {
	private readonly state: DemoState;
	private readonly viewers = new Set<ServerResponse>();
	private server?: Server;
	// Moves since the last taxisMoved, by taxi, and the timer that sends them
	private readonly moves = new Map<string, GeoPoint>();
	private moveTimer?: ReturnType<typeof setTimeout>;

	// Keep the given settings; nothing listens before listen()
	constructor(
		private readonly config: DemoConfig,
		riderPlaces: RiderPlaces,
		timeScale: number,
		billingPlan: BillingPlan,
	) {
		this.state = {
			zones: new Map(),
			operators: [],
			billingPlan,
			taxis: new Map(),
			riderPlaces,
			tasks: new Map(),
			steps: [],
			timeScale,
		};
	}

	// The rider's pickup and dropoff for the next ride
	get riderPlaces(): RiderPlaces {
		return this.state.riderPlaces;
	}

	// The time scale the taxis drive at now
	get timeScale(): number {
		return this.state.timeScale;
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
		return this.state.zones.get(uri);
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
		const snapshot = this.snapshot();
		for (const viewer of this.viewers) {
			this.write(viewer, snapshot);
		}
	}

	// Set the zones, operators and taxis every snapshot starts from
	setScene(scene: DemoScene): void {
		for (const zone of scene.zones) {
			this.state.zones.set(zone.uri, zone);
		}
		for (const taxi of scene.taxis) {
			this.state.taxis.set(taxi.did, taxi);
		}
		this.state.operators = scene.operators;
		this.state.riderPlaces = scene.riderPlaces;
		this.state.timeScale = scene.timeScale;
		if (scene.routing !== undefined) {
			this.state.routing = scene.routing;
		}
	}

	// Serve the events and the commands; call onViewer for every page that connects
	listen(onViewer: () => void, onCommand: CommandHandler): void {
		const { eventsPort, eventsPath, commandPath } = this.config;
		this.server = createServer((request, response) => {
			for (const [name, value] of Object.entries(this.corsHeaders(request))) {
				response.setHeader(name, value);
			}
			if (request.method === "OPTIONS") {
				response.writeHead(204).end();
			} else if (request.method === "GET" && request.url === eventsPath) {
				this.follow(request, response);
				onViewer();
			} else if (request.method === "POST" && request.url === commandPath) {
				this.command(request, response, onCommand);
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
		for (const viewer of this.viewers) {
			viewer.end();
		}
		this.server?.close();
	}

	// Apply an event to the state, then send it
	send(event: DemoEvent): void {
		this.apply(event);
		for (const viewer of this.viewers) {
			this.write(viewer, event);
		}
	}

	private apply(event: DemoEvent): void {
		const { state } = this;
		switch (event.type) {
			case "zone":
				state.zones.set(event.zone.uri, event.zone);
				break;
			case "operator":
				state.operators = state.operators.map((operator) =>
					operator.did === event.operator.did ? event.operator : operator,
				);
				break;
			case "taxisMoved":
				for (const { did, position } of event.moves) {
					const taxi = state.taxis.get(did);
					if (taxi !== undefined) {
						taxi.position = position;
					}
				}
				break;
			case "setup":
				if (event.setup === undefined) {
					delete state.setup;
				} else {
					state.setup = event.setup;
				}
				break;
			case "crowd":
				state.crowd = event.crowd;
				break;
			case "crowdRiders":
				state.crowdRiders = event.riders;
				break;
			case "taxiCourse":
			case "taxiStatus": {
				const taxi = state.taxis.get(event.did);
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
			case "riderPlaces":
				state.riderPlaces = event.places;
				break;
			case "rideRefused":
				state.refusal = event.reason;
				delete state.ride;
				break;
			case "ride":
				state.ride = event.ride;
				delete state.refusal;
				break;
			case "riderWaiting":
				if (event.waiting === undefined) {
					delete state.waiting;
				} else {
					state.waiting = event.waiting;
				}
				break;
			case "coordinatorTask":
				state.tasks.set(event.task.taskId, event.task);
				// Oldest first (a Map keeps the order tasks arrived in): drop the oldest
				for (const taskId of state.tasks.keys()) {
					if (state.tasks.size <= this.config.maxTasksInSnapshot) {
						break;
					}
					state.tasks.delete(taskId);
				}
				break;
			case "step":
				state.steps.push(event.step);
				if (state.steps.length > 2 * this.config.maxStepsInSnapshot) {
					state.steps.splice(0, this.config.maxStepsInSnapshot);
				}
				break;
			case "timeScale":
				state.timeScale = event.timeScale;
				if (event.next === undefined) {
					delete state.nextTimeScale;
				} else {
					state.nextTimeScale = event.next;
				}
				break;
		}
	}

	// A page follows the events: first the snapshot, then every event
	private follow(request: IncomingMessage, response: ServerResponse): void {
		// no-transform: a proxy in between (the page's rewrite, view/next.config.ts) must pass each
		// event on at once instead of compressing, which holds events back
		response.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache, no-transform",
		});
		this.write(response, this.snapshot());
		this.viewers.add(response);
		request.on("close", () => this.viewers.delete(response));
	}

	// A page posts a command: 204 once done, 400 with the reason if not; what the command changed
	// reaches every page as events
	private command(
		request: IncomingMessage,
		response: ServerResponse,
		onCommand: CommandHandler,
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
			let command: unknown;
			try {
				command = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {
				response.writeHead(400).end("Not JSON");
				return;
			}
			onCommand(command).then(
				() => response.writeHead(204).end(),
				(error: unknown) =>
					response
						.writeHead(400)
						.end(error instanceof Error ? error.message : String(error)),
			);
		});
	}

	// The current state as one event; only the latest steps, so it stays small
	private snapshot(): DemoEvent {
		const { state } = this;
		return {
			type: "snapshot",
			zones: [...state.zones.values()],
			operators: state.operators,
			billingPlan: state.billingPlan,
			taxis: [...state.taxis.values()],
			riderPlaces: state.riderPlaces,
			...(state.ride === undefined ? {} : { ride: state.ride }),
			...(state.refusal === undefined ? {} : { refusal: state.refusal }),
			...(state.waiting === undefined ? {} : { waiting: state.waiting }),
			tasks: [...state.tasks.values()],
			steps: state.steps.slice(-this.config.maxStepsInSnapshot),
			timeScale: state.timeScale,
			...(state.nextTimeScale === undefined
				? {}
				: { nextTimeScale: state.nextTimeScale }),
			...(state.routing === undefined ? {} : { routing: state.routing }),
			limits: this.config.commandLimits,
			...(state.setup === undefined ? {} : { setup: state.setup }),
			...(state.crowd === undefined ? {} : { crowd: state.crowd }),
			...(state.crowdRiders === undefined
				? {}
				: { crowdRiders: state.crowdRiders }),
		};
	}

	// Send one event as a server-sent event
	private write(viewer: ServerResponse, event: DemoEvent): void {
		viewer.write(`data: ${JSON.stringify(event)}\n\n`);
	}
}
