import { l } from "@atproto/lex";
import * as hivemind from "../../core/protocol/generated/com/hivemind-network.js";
import type { TaskHandle } from "../../core/protocol/interfaces/internal/client_lib.js";
import type { ProtocolLogEntry } from "../../core/protocol/interfaces/internal/protocol_log.js";
import { isEndPhase } from "../../core/protocol/interfaces/internal/task_phases.js";
import type {
	Did,
	TaskState,
} from "../../core/protocol/interfaces/internal/types.js";
import { HivemindRequester } from "../../hivemind_sdk/hivemind_requester.js";
import type { DemoConnection } from "./demo_connection.js";
import type { Coverage, CrowdStats, GeoPoint } from "./demo_events.js";
import { rideIn, seededRandom } from "./simulation/scaled_fleet.js";

// A crowd of riders besides the page's rider: each its own account, asking for a ride in a public
// zone, waiting for it to end, pausing, and asking again. They make the demo as busy as a city;
// the page shows only how many there are and how their rides end, and the protocol log of the
// page's rider alone (run_demo.ts). A ride no taxi took even at the widest search is kept, as a
// request with widestSearch, by about half of them; the others give up and pause.
// Rides go between places on the roads the taxis drove (notePlaces), so no request lies far from
// a road; until enough are known, anywhere in the zone.
// Used by: run_demo.ts (--crowd), scripts/load/load_driver.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const RIDE_REQUEST_TYPE = "com.hivemind-network.mobility.ride#request";
// The riders' accounts: demo-crowd-1, demo-crowd-2, … (on a PDS under its handle domain)
const ACCOUNT_PREFIX = "demo-crowd-";
// Accounts set up at once
const SETUP_CONCURRENCY = 8;
// Places on the roads kept for rides; the newest replace the oldest
const MAX_PLACES = 2_000;
// Every this many points of a taxi's course one becomes a place
const PLACE_SPACING = 25;
// Share of riders who keep a request no taxi took even at the widest search
const KEEP_SHARE = 0.5;
// The crowd's tasks remembered, the newest
const MAX_TASKS = 10_000;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Crowd
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface CrowdConfig {
	// Riders in the crowd; their accounts are demo-crowd-<n>
	riders: number;
	// Mean real milliseconds a rider pauses between two rides, at the fleet's time scale (scaled)
	pauseMs: number;
	// The zones rides lie in
	zones: readonly Coverage[];
	// Seed of the riders' random choices
	seed?: number;
}

export interface CrowdHooks {
	// A rider wrote a request: its task, from now on one of the crowd's
	onRequested?(taskId: string): void;
	// A taxi was assigned, as the first state that names one shows it, ms after the request was
	// written; a rider may never see the assigned phase itself when the ride moves on quickly
	onAssigned?(taskId: string, sinceRequestMs: number): void;
	// The task's phase changed, ms after its request was written
	onState?(taskId: string, state: TaskState, sinceRequestMs: number): void;
	// The numbers changed
	onStats?(stats: CrowdStats): void;
	onError(error: unknown): void;
}

export class Crowd {
	private readonly clients: HivemindRequester[] = [];
	// The riders' accounts
	private readonly riders = new Set<string>();
	private readonly places: GeoPoint[] = [];
	private readonly tasks = new Set<string>();
	private readonly random: () => number;
	private readonly stats: CrowdStats = {
		riders: 0,
		requests: 0,
		assigned: 0,
		completed: 0,
		noOffers: 0,
		otherEnds: 0,
	};
	private running = false;
	private loops: Promise<void>[] = [];
	private readonly sleeping = new Set<() => void>();

	constructor(
		private readonly config: CrowdConfig,
		private readonly hooks: CrowdHooks,
		// A pause of the config at the simulation's speed now (simulation/time_scale.ts)
		private readonly scaled: (intervalMs: number) => number = (intervalMs) =>
			intervalMs,
	) {
		this.random = seededRandom(config.seed ?? 7);
	}

	// Whether a task is one of the crowd's
	owns(taskId: string): boolean {
		return this.tasks.has(taskId);
	}

	// An entry of the protocol log: a request one of the riders wrote makes its task the crowd's
	// from its first entry on, which can come before the rider learns the task's id
	observe(entry: ProtocolLogEntry): void {
		if (
			entry.type === "record" &&
			entry.place === "requestIntake" &&
			entry.taskId !== undefined &&
			this.riders.has(entry.author)
		) {
			this.remember(entry.taskId);
		}
	}

	// Places on the roads, from a taxi's course along the roads
	notePlaces(points: readonly GeoPoint[]): void {
		for (let index = 0; index < points.length; index += PLACE_SPACING) {
			this.places.push(points[index]);
		}
		if (this.places.length > MAX_PLACES) {
			this.places.splice(0, this.places.length - MAX_PLACES);
		}
	}

	// The riders' accounts, registered as requesters; onReady after each
	async setUp(
		connection: DemoConnection,
		coordinator: Did,
		onReady?: (ready: number, total: number) => void,
	): Promise<void> {
		let next = 0;
		const total = this.config.riders;
		const worker = async () => {
			while (next < total) {
				const index = next++;
				const account = await connection.participant(
					`${ACCOUNT_PREFIX}${index + 1}`,
				);
				const client = new HivemindRequester({
					gateway: account.gateway,
					coordinator,
				});
				await client.register();
				this.riders.add(account.did);
				this.clients.push(client);
				this.stats.riders = this.clients.length;
				onReady?.(this.clients.length, total);
			}
		};
		await Promise.all(
			Array.from({ length: Math.min(SETUP_CONCURRENCY, total) }, worker),
		);
		this.hooks.onStats?.({ ...this.stats });
	}

	// Every rider starts after a first pause, spread over one pause
	start(): void {
		if (this.running) {
			return;
		}
		this.running = true;
		this.loops = this.clients.map((client) =>
			this.ride(client).catch((error) => this.hooks.onError(error)),
		);
	}

	// No more rides; waits for the riders to stop (a ride under way is left to its task)
	async stop(): Promise<void> {
		this.running = false;
		for (const wake of this.sleeping) {
			wake();
		}
		await Promise.allSettled(this.loops);
	}

	// One rider: pause, ask, follow the ride to its end, again
	private async ride(client: HivemindRequester): Promise<void> {
		await this.pause(this.random() * this.config.pauseMs);
		let keep: { pickup: GeoPoint; dropoff: GeoPoint } | undefined;
		while (this.running) {
			const { zones } = this.config;
			const zone = zones[Math.floor(this.random() * zones.length)];
			const ride = keep ?? rideIn(zone, this.random, this.places);
			let state: TaskState | undefined;
			try {
				state = await this.request(client, ride, keep !== undefined);
			} catch (error) {
				this.hooks.onError(error);
			}
			// The widest search found no taxi: keep the request, as widely, or give up
			const exhausted =
				state?.phase === "noOffers" &&
				state.search !== undefined &&
				state.search.batch >= state.search.batches;
			keep = exhausted && this.random() < KEEP_SHARE ? ride : undefined;
			await this.pause(
				keep === undefined
					? (0.5 + this.random()) * this.config.pauseMs
					: this.config.pauseMs / 4,
			);
		}
	}

	// Write the request and follow its task to the end phase; resolves with that state
	private async request(
		client: HivemindRequester,
		{ pickup, dropoff }: { pickup: GeoPoint; dropoff: GeoPoint },
		widestSearch: boolean,
	): Promise<TaskState | undefined> {
		const writtenAt = Date.now();
		const payload = hivemind.mobility.ride.request.parse({
			$type: RIDE_REQUEST_TYPE,
			pickup,
			dropoff,
			passengers: 1,
		});
		const task: TaskHandle = await client.request(
			l.asUnknown$TypedObject({ ...payload, $type: RIDE_REQUEST_TYPE }),
			{ selectionMode: "auto", ...(widestSearch ? { widestSearch } : {}) },
		);
		this.remember(task.taskId);
		this.stats.requests++;
		this.hooks.onRequested?.(task.taskId);
		this.hooks.onStats?.({ ...this.stats });
		try {
			return await new Promise<TaskState | undefined>((resolve) => {
				let assigned = false;
				let stopState = () => {};
				// The end phase, or undefined once the rider stops or the task cannot be followed
				const finish = (state: TaskState | undefined) => {
					stopState();
					this.sleeping.delete(stopWaiting);
					resolve(state);
				};
				const stopWaiting = () => finish(undefined);
				stopState = task.onState((state) => {
					this.hooks.onState?.(task.taskId, state, Date.now() - writtenAt);
					if (state.assignedAgent !== undefined && !assigned) {
						assigned = true;
						this.stats.assigned++;
						this.hooks.onAssigned?.(task.taskId, Date.now() - writtenAt);
						this.hooks.onStats?.({ ...this.stats });
					}
					if (isEndPhase(state.phase)) {
						if (state.phase === "completed") {
							this.stats.completed++;
						} else if (state.phase === "noOffers") {
							this.stats.noOffers++;
						} else {
							this.stats.otherEnds++;
						}
						this.hooks.onStats?.({ ...this.stats });
						finish(state);
					}
				});
				if (!this.running) {
					stopWaiting();
					return;
				}
				this.sleeping.add(stopWaiting);
				task.ready.catch(stopWaiting);
			});
		} finally {
			task.close();
		}
	}

	// Keep the crowd's newest tasks, so their protocol log stays off the page also after they end
	private remember(taskId: string): void {
		this.tasks.add(taskId);
		if (this.tasks.size > MAX_TASKS) {
			const [oldest] = this.tasks;
			this.tasks.delete(oldest);
		}
	}

	// A pause at the simulation's speed, ended early by stop()
	private pause(intervalMs: number): Promise<void> {
		return new Promise((resolve) => {
			const wake = () => {
				clearTimeout(timer);
				this.sleeping.delete(wake);
				resolve();
			};
			const timer = setTimeout(wake, this.scaled(intervalMs));
			timer.unref?.();
			this.sleeping.add(wake);
			if (!this.running && this.loops.length > 0) {
				wake();
			}
		});
	}
}
