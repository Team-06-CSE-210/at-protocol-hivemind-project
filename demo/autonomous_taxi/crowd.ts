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
import type {
	CrowdRider,
	CrowdStats,
	GeoPoint,
	TaxiStatus,
} from "./demo_events.js";
import { RoadCells } from "./simulation/road_cells.js";
import {
	drawZone,
	rideFrom,
	seededRandom,
	type WeightedZone,
} from "./simulation/scaled_fleet.js";

// A crowd of riders besides the page's rider: each its own account, asking for a ride in a public
// zone, waiting for it to end, pausing, and asking again. They make the demo as busy as a city;
// the page shows how many there are and how their rides end, the riders who wait at their pickup
// (onWaiting, until their taxi has them on board or the ride ends), and the protocol log of the
// page's rider alone (run_demo.ts). A ride no taxi took even at the widest search is kept, as a
// request with widestSearch, by about half of them; the others give up and pause.
// A ride starts in a zone drawn by the riders' shares (config/spawn_zones.json) and ends 1 to 15 km
// away, anywhere a zone that covers the pickup covers too (scaled_fleet.ts, rideFrom). With a
// route service both ends are places on the roads the demo knows (the taxis' starts and routes,
// noteRoads), so no ride starts in the sea or off the map's roads; until the taxis have driven
// in a zone, its rides wait. Without one, the taxis drive straight lines and any point will do.
// The crowd can stop asking (stopAsking: each rider follows the ride it has to its end, then
// rests) and start again (start).
// Used by: run_demo.ts (--crowd), scripts/load/load_driver.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const RIDE_REQUEST_TYPE = "com.hivemind-network.mobility.ride#request";
// The riders' accounts: demo-crowd-1, demo-crowd-2, … (on a PDS under its handle domain)
const ACCOUNT_PREFIX = "demo-crowd-";
// Accounts set up at once
const SETUP_CONCURRENCY = 8;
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
	// The zones rides lie in, with their shares of the rides
	zones: readonly WeightedZone[];
	// With a route service: a ride's ends are places on the roads the demo knows (noteRoads); else
	// any point (straight lines, or the load test's stand-in roads)
	onKnownRoads?: boolean;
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
	// The riders who wait at their pickups changed: all of them, as they wait now
	onWaiting?(riders: CrowdRider[]): void;
	onError(error: unknown): void;
}

export class Crowd {
	private readonly clients: HivemindRequester[] = [];
	// The riders' accounts
	private readonly riders = new Set<string>();
	private readonly roads = new RoadCells();
	private readonly tasks = new Set<string>();
	// The riders who wait at their pickups, by task
	private readonly waiting = new Map<string, CrowdRider>();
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
	// Once stop() was called: a ride just requested is not followed either
	private stopped = false;
	private readonly loops = new Set<Promise<void>>();
	// The riders whose loop runs: none of them starts a second one
	private readonly active = new Set<HivemindRequester>();
	// Who rests between rides, and who follows a ride: woken by stopAsking() and stop(), and by
	// stop() alone
	private readonly resting = new Set<() => void>();
	private readonly following = new Set<() => void>();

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

	// Places on roads: the taxis' starts and their courses along the roads
	noteRoads(points: readonly GeoPoint[]): void {
		this.roads.note(points);
	}

	// What a taxi does now, as the runner reads it from the protocol log: once a rider's taxi has
	// them on board (inProgress), the rider no longer waits at the pickup
	noteTaxiStatus(did: string, status: TaxiStatus): void {
		if (status !== "inProgress") {
			return;
		}
		for (const [taskId, rider] of this.waiting) {
			if (rider.taxi === did) {
				this.stopWaiting(taskId);
			}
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

	// Whether the riders ask for rides (start), or have stopped asking (stopAsking, stop)
	get asking(): boolean {
		return this.running;
	}

	// Every rider starts after a first pause, spread over one pause; after stopAsking, again those
	// whose last ride has ended (the others go on once it does)
	start(): void {
		if (this.running) {
			return;
		}
		this.running = true;
		for (const client of this.clients) {
			if (!this.active.has(client)) {
				this.launch(client);
			}
		}
	}

	// No more requests: a rider with a ride under way follows it to its end, the others stop
	// resting at once; start() lets them ask again
	stopAsking(): void {
		this.running = false;
		for (const wake of this.resting) {
			wake();
		}
	}

	// No more rides; waits for the riders to stop (a ride under way is left to its task)
	async stop(): Promise<void> {
		this.running = false;
		this.stopped = true;
		for (const wake of [...this.resting, ...this.following]) {
			wake();
		}
		await Promise.allSettled([...this.loops]);
	}

	private launch(client: HivemindRequester): void {
		const loop = this.loop(client);
		this.loops.add(loop);
		loop.finally(() => this.loops.delete(loop));
	}

	// One rider's loop, marked active while it runs
	private async loop(client: HivemindRequester): Promise<void> {
		this.active.add(client);
		try {
			await this.ride(client);
		} catch (error) {
			this.hooks.onError(error);
		} finally {
			this.active.delete(client);
			// Asked to start again while this rider still followed its ride
			if (this.running) {
				this.launch(client);
			}
		}
	}

	// One rider: pause, ask, follow the ride to its end, again
	private async ride(client: HivemindRequester): Promise<void> {
		await this.pause(this.random() * this.config.pauseMs);
		let keep: { pickup: GeoPoint; dropoff: GeoPoint } | undefined;
		const roads = this.config.onKnownRoads === true ? this.roads : undefined;
		while (this.running) {
			const zone = drawZone(this.config.zones, this.random);
			const ride =
				keep ?? rideFrom(zone, this.config.zones, this.random, roads);
			// No ride on known roads yet (the taxis have not driven there): try again later
			if (ride === undefined) {
				await this.pause(this.config.pauseMs / 4);
				continue;
			}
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
		this.waiting.set(task.taskId, { taskId: task.taskId, pickup });
		this.hooks.onWaiting?.([...this.waiting.values()]);
		try {
			return await new Promise<TaskState | undefined>((resolve) => {
				let assigned = false;
				let stopState = () => {};
				// The end phase, or undefined once the rider stops or the task cannot be followed
				const finish = (state: TaskState | undefined) => {
					stopState();
					this.following.delete(stopWaiting);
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
						// The rider waits for this taxi now
						const rider = this.waiting.get(task.taskId);
						if (rider !== undefined) {
							this.waiting.set(task.taskId, {
								...rider,
								taxi: state.assignedAgent,
							});
							this.hooks.onWaiting?.([...this.waiting.values()]);
						}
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
				if (this.stopped) {
					stopWaiting();
					return;
				}
				this.following.add(stopWaiting);
				task.ready.catch(stopWaiting);
			});
		} finally {
			// The ride ended, or the rider stopped following it: no longer waiting
			this.stopWaiting(task.taskId);
			task.close();
		}
	}

	// A rider no longer waits at the pickup
	private stopWaiting(taskId: string): void {
		if (this.waiting.delete(taskId)) {
			this.hooks.onWaiting?.([...this.waiting.values()]);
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

	// A pause at the simulation's speed, ended early by stopAsking() and stop()
	private pause(intervalMs: number): Promise<void> {
		return new Promise((resolve) => {
			const wake = () => {
				clearTimeout(timer);
				this.resting.delete(wake);
				resolve();
			};
			const timer = setTimeout(wake, this.scaled(intervalMs));
			timer.unref?.();
			this.resting.add(wake);
			if (!this.running) {
				wake();
			}
		});
	}
}
