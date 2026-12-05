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
	DemoEvent,
	Operator,
	ProtocolStep,
	Ride,
	RiderPlaces,
	Taxi,
	Zone,
} from "./demo_events.js";

// The demo runner's side of the demo page (view/): server-sent events at config.eventsPath, which
// keep every open page current, and commands the page posts as JSON to config.commandPath. The
// stream keeps the current state, so a page that connects late starts from a snapshot.
// Used by: run_demo.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Any origin: the page runs on its own port (view/, next dev)
const CORS_HEADERS = {
	"Access-Control-Allow-Origin": "*",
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
	tasks: Map<string, CoordinatorTask>;
	steps: ProtocolStep[];
	timeScale: number;
	routing?: string;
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
			if (request.method === "OPTIONS") {
				response.writeHead(204, CORS_HEADERS).end();
			} else if (request.method === "GET" && request.url === eventsPath) {
				this.follow(request, response);
				onViewer();
			} else if (request.method === "POST" && request.url === commandPath) {
				this.command(request, response, onCommand);
			} else {
				response.writeHead(404, CORS_HEADERS).end();
			}
		}).listen(eventsPort);
	}

	// Close every stream and stop listening
	close(): void {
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
			case "taxiMoved":
			case "taxiCourse":
			case "taxiStatus": {
				const taxi = state.taxis.get(event.did);
				if (taxi === undefined) {
					break;
				}
				if (event.type === "taxiMoved") {
					taxi.position = event.position;
				} else if (event.type === "taxiStatus") {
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
			case "coordinatorTask":
				state.tasks.set(event.task.taskId, event.task);
				break;
			case "step":
				state.steps.push(event.step);
				if (state.steps.length > 2 * this.config.maxStepsInSnapshot) {
					state.steps.splice(0, this.config.maxStepsInSnapshot);
				}
				break;
			case "timeScale":
				state.timeScale = event.timeScale;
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
			...CORS_HEADERS,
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
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			body += chunk;
			if (body.length > this.config.maxCommandBytes) {
				request.destroy();
			}
		});
		request.on("end", () => {
			let command: unknown;
			try {
				command = JSON.parse(body);
			} catch {
				response.writeHead(400, CORS_HEADERS).end("Not JSON");
				return;
			}
			onCommand(command).then(
				() => response.writeHead(204, CORS_HEADERS).end(),
				(error: unknown) =>
					response
						.writeHead(400, CORS_HEADERS)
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
			tasks: [...state.tasks.values()],
			steps: state.steps.slice(-this.config.maxStepsInSnapshot),
			timeScale: state.timeScale,
			...(state.routing === undefined ? {} : { routing: state.routing }),
			limits: this.config.commandLimits,
		};
	}

	// Send one event as a server-sent event
	private write(viewer: ServerResponse, event: DemoEvent): void {
		viewer.write(`data: ${JSON.stringify(event)}\n\n`);
	}
}
