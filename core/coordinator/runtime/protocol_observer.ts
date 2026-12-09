import { createWriteStream } from "node:fs";
import * as hivemind from "../../protocol/generated/com/hivemind-network.js";
import {
	type AtprotoGateway,
	type RecordChange,
	SpaceAccessDeniedError,
} from "../../protocol/interfaces/internal/atproto_gateway.js";
import type {
	AnomalyRule,
	ProtocolLogEntry,
	ProtocolPlace,
	TaskMilestone,
} from "../../protocol/interfaces/internal/protocol_log.js";
import { isEndPhase } from "../../protocol/interfaces/internal/task_phases.js";
import type {
	AtUri,
	Datetime,
	Did,
	SpaceRef,
	TaskId,
} from "../../protocol/interfaces/internal/types.js";
import {
	feedSpaceRef,
	offerIntakeSpaceRef,
	requestIntakeSpaceRef,
	taskSpaceRef,
} from "../../protocol/protocol_config/space_definition.js";
import {
	DEFAULT_OBSERVER_CONFIG,
	type ObserverConfig,
} from "../config/observer_config.js";
import type { Clock } from "../library/clock.js";
import {
	matchesLexicon,
	placeOf,
	taskIdOf,
	writerOf,
	writtenAtOf,
} from "../library/observation_rules.js";

// The protocol observer: follows what is written on the protocol with the coordinator's account,
// which as the space authority may read every space, and reports it as a protocol log
// (interfaces/internal/protocol_log.ts): every record, when each task reached its next step, and
// records that break a rule of task_lifecycle.md. It only reads; the coordinator does not depend
// on it. Calls (register, checkAccess) are not records, so it does not see them.
// Used by: main.ts (log file, when ObserverConfig.logFile is set), startInMemoryCoordinator (demo)

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const FEED_DECLARATION = hivemind.feed.declaration.$nsid;
const PROFILE = hivemind.agent.profile.$nsid;
const REQUEST = hivemind.requester.request.$nsid;
const OFFER = hivemind.agent.offer.$nsid;
const DISPATCH = hivemind.coordinator.dispatch.$nsid;
const TASK_STATE = hivemind.coordinator.taskState.$nsid;
const ASSIGNMENT = hivemind.coordinator.assignment.$nsid;
const PROGRESS = hivemind.agent.progress.$nsid;
const STATUS = hivemind.agent.status.$nsid;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Observer
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface ProtocolObserverDependencies {
	// A gateway acting as the coordinator. Give the observer one of its own without a revision
	// store, so every space it follows is replayed from the start (atproto_gateway.ts).
	gateway: Pick<AtprotoGateway, "watchPublic" | "watchSpace">;
	coordinator: Did;
	clock: Clock;
	// Every entry, in the order the observer makes them
	onEntry(entry: ProtocolLogEntry): void;
	// Failures while following a space; defaults to console.error
	onError?(error: unknown): void;
	// Feeds declared before the observer started; the firehose only delivers new declarations
	feeds?: readonly AtUri[];
}

// Following one space: started, how to retry it now while refused, and a promise for whenFollowing
interface FollowState {
	started: boolean;
	retryNow?: () => void;
	followed: Promise<void>;
	resolve(): void;
	reject(error: unknown): void;
}

// What the observer knows about one task
interface ObservedTask {
	taskId: TaskId;
	// When the observer received the request; unknown for a task first seen through another record
	requestedAt?: number;
	requester?: Did;
	respondBy?: number;
	// Two-step offers (ADR-013): the agents asked for precise offers, and until when they may answer
	refine?: { agents: Set<Did>; respondBy: number };
	endPhase?: string;
	endWrittenAt?: number;
	assignedAgent?: Did;
	openDispatches: Set<SpaceRef>;
	milestones: Set<TaskMilestone>;
	// The winner a dispatch named when it closed (ADR-018)
	namedWinner?: Did;
	// Whether the dispatches are checked to be gone: once the task left collecting and, in choose
	// mode, awaitingSelection (ADR-016)
	dispatchCheckArmed?: boolean;
	stopWatch?: () => void;
	// Requested before ObserverConfig.tasksSince: its records are logged, nothing else
	earlier?: boolean;
}

export class ProtocolObserver {
	private readonly tasks = new Map<TaskId, ObservedTask>();
	// Tasks each agent was assigned and that have not ended (ADR-008 allows one)
	private readonly activeTasksOfAgent = new Map<Did, Set<TaskId>>();
	private readonly followStates = new Map<SpaceRef, FollowState>();
	private readonly stopWatches = new Set<() => void>();
	private readonly cancelTimers = new Set<() => void>();
	private readonly onError: (error: unknown) => void;
	private stopped = false;

	// Follow nothing before start()
	constructor(
		private readonly dependencies: ProtocolObserverDependencies,
		private readonly config: ObserverConfig = DEFAULT_OBSERVER_CONFIG,
	) {
		this.onError = dependencies.onError ?? ((error) => console.error(error));
	}

	// Follow the public records, both intakes (the offer intake unless followOfferIntake is false)
	// and the given feeds; task spaces and new feeds follow as their requests and declarations arrive
	async start(): Promise<void> {
		const { gateway, coordinator, feeds = [] } = this.dependencies;
		this.stopWatches.add(
			await gateway.watchPublic([FEED_DECLARATION, PROFILE], (change) =>
				this.receive(change),
			),
		);
		await this.follow(requestIntakeSpaceRef(coordinator));
		if (this.config.followOfferIntake !== false) {
			await this.follow(offerIntakeSpaceRef(coordinator));
		}
		for (const feed of feeds) {
			await this.follow(await feedSpaceRef(coordinator, feed));
		}
	}

	// Stop following every space and cancel pending checks
	stop(): void {
		this.stopped = true;
		for (const stopWatch of this.stopWatches) {
			stopWatch();
		}
		this.stopWatches.clear();
		for (const cancel of this.cancelTimers) {
			cancel();
		}
		this.cancelTimers.clear();
	}

	// * * * * * * * * * * * * * * * * * *
	// Following spaces
	// * * * * * * * * * * * * * * * * * *

	// Resolve once the observer follows the space; reject if it gave up on it (spaceTimeoutMs).
	// Lets a caller wait before it writes records it wants observed, e.g. the demo's first ride.
	whenFollowing(space: SpaceRef): Promise<void> {
		return this.followState(space).followed;
	}

	// Follow a space once. A space the coordinator has not created yet refuses the watch, so try
	// again every spaceRetryMs until spaceTimeoutMs, or at once when retryNow() learns it exists.
	// Resolves after the first attempt.
	private async follow(
		space: SpaceRef,
		onFollowed?: (stopWatch: () => void) => void,
	): Promise<void> {
		const state = this.followState(space);
		if (state.started) {
			return;
		}
		state.started = true;
		const giveUpAt = this.nowMs() + this.config.spaceTimeoutMs;
		const attempt = async (): Promise<void> => {
			state.retryNow = undefined;
			if (this.stopped) {
				return;
			}
			try {
				const stopWatch = await this.dependencies.gateway.watchSpace(
					space,
					(change) => this.receive({ ...change, space: change.space ?? space }),
				);
				if (this.stopped) {
					stopWatch();
					return;
				}
				this.stopWatches.add(stopWatch);
				state.resolve();
				onFollowed?.(() => {
					stopWatch();
					this.stopWatches.delete(stopWatch);
				});
			} catch (error) {
				if (!(error instanceof SpaceAccessDeniedError)) {
					state.reject(error);
					this.onError(error);
					return;
				}
				if (this.nowMs() >= giveUpAt) {
					state.reject(error);
					return;
				}
				const cancel = this.after(this.config.spaceRetryMs, () => {
					attempt().catch(this.onError);
				});
				state.retryNow = () => {
					cancel();
					attempt().catch(this.onError);
				};
			}
		};
		await attempt();
	}

	// Try a refused space again now: something showed that it exists
	private retryNow(space: SpaceRef): void {
		this.followStates.get(space)?.retryNow?.();
	}

	// What the observer knows about following a space, created on first use
	private followState(space: SpaceRef): FollowState {
		let state = this.followStates.get(space);
		if (state === undefined) {
			let resolve = () => {};
			let reject: (error: unknown) => void = () => {};
			const followed = new Promise<void>((resolveFollowed, rejectFollowed) => {
				resolve = resolveFollowed;
				reject = rejectFollowed;
			});
			// A rejection nobody waits for is not an error; follow() reports real failures
			followed.catch(() => {});
			state = { started: false, followed, resolve, reject };
			this.followStates.set(space, state);
		}
		return state;
	}

	// * * * * * * * * * * * * * * * * * *
	// Records
	// * * * * * * * * * * * * * * * * * *

	// Log a change, check it against the rules, and update what is known about its task. Agent
	// statuses are left out: every agent replaces its own at a fixed interval, they belong to no
	// task, and the log would be mostly them (ADR-017)
	private receive(change: RecordChange): void {
		if (this.stopped || change.collection === STATUS) {
			return;
		}
		const { action, author, collection, rkey, record, space } = change;
		const place = placeOf(space);
		const taskId = taskIdOf(place, space, rkey, record);
		const writtenAt = action === "delete" ? undefined : writtenAtOf(record);
		this.emit({
			type: "record",
			observedAt: this.nowIso(),
			place,
			...(space === undefined ? {} : { space }),
			action,
			author,
			collection,
			rkey,
			...(taskId === undefined ? {} : { taskId }),
			...(writtenAt === undefined ? {} : { writtenAt: writtenAt as Datetime }),
			...(this.config.includeRecords && record !== undefined ? { record } : {}),
		});

		// 1. The record must match its lexicon; readers drop one that does not
		if (action !== "delete" && !matchesLexicon(collection, record)) {
			this.anomaly(
				"invalidRecord",
				`${collection} does not match its lexicon`,
				{
					author,
					taskId,
				},
			);
			return;
		}

		// 2. Only the right role writes each collection in each place; readers drop the others, so
		//    such a record changes nothing about its task here either
		const task = taskId === undefined ? undefined : this.taskOf(taskId);
		if (task?.earlier || !this.checkWriter(place, change, task)) {
			return;
		}

		// 3. What the record means for its task
		if (action === "delete") {
			if (place === "feed" && task !== undefined && space !== undefined) {
				task.openDispatches.delete(space);
			}
			return;
		}
		if (place === "public") {
			this.publicRecord(change);
		} else if (task !== undefined) {
			this.taskRecord(place, change, task, writtenAt);
		}
	}

	// A feed declaration naming this coordinator: follow its feed space once the coordinator has
	// created it
	private publicRecord({
		collection,
		author,
		rkey,
		record,
	}: RecordChange): void {
		if (collection !== FEED_DECLARATION) {
			return;
		}
		const declaration = hivemind.feed.declaration.main.safeParse(record);
		if (
			!declaration.success ||
			declaration.value.coordinator !== this.dependencies.coordinator
		) {
			return;
		}
		const feed = `at://${author}/${FEED_DECLARATION}/${rkey}` as AtUri;
		feedSpaceRef(this.dependencies.coordinator, feed)
			.then((space) => this.follow(space))
			.catch(this.onError);
	}

	// A record about a task: request, dispatch, offer, or one in the task space
	private taskRecord(
		place: ProtocolPlace,
		change: RecordChange,
		task: ObservedTask,
		writtenAt: string | undefined,
	): void {
		const { collection, author, record, space } = change;
		if (place === "requestIntake" && collection === REQUEST) {
			this.request(task, author, writtenAt);
		} else if (place === "feed" && collection === DISPATCH && space) {
			this.dispatch(task, space, record);
		} else if (place === "offerIntake" && collection === OFFER) {
			this.offer(task, author, writtenAt);
		} else if (place === "task" && collection === TASK_STATE) {
			this.taskState(task, record, writtenAt);
		} else if (place === "task" && collection === ASSIGNMENT) {
			this.assignment(task, record);
		} else if (place === "task" && collection === PROGRESS) {
			this.progress(task, author, writtenAt);
		}
	}

	// A request opens the task: its timings start here, and its task space is followed
	private request(
		task: ObservedTask,
		requester: Did,
		writtenAt: string | undefined,
	): void {
		if (task.requestedAt !== undefined) {
			return;
		}
		// A request from before this observer's time (tasksSince): its task is not followed
		const { tasksSince } = this.config;
		if (
			tasksSince !== undefined &&
			writtenAt !== undefined &&
			Date.parse(writtenAt) < tasksSince
		) {
			task.earlier = true;
			return;
		}
		task.requestedAt = this.nowMs();
		task.requester = requester;
		this.milestone(task, "requested");
		this.follow(
			taskSpaceRef(this.dependencies.coordinator, task.taskId),
			(stopWatch) => {
				task.stopWatch = stopWatch;
			},
		).catch(this.onError);
	}

	// A call for offers in a feed space: open until deleted, or closed by naming the agent the task
	// was assigned to (ADR-018), who must be the one the signed assignment names. The coordinator
	// creates the task space before it dispatches, so a task space still refused can be followed now.
	private dispatch(task: ObservedTask, space: SpaceRef, record: unknown): void {
		const dispatch = hivemind.coordinator.dispatch.main.parse(record);
		this.retryNow(taskSpaceRef(this.dependencies.coordinator, task.taskId));
		if (dispatch.assignedAgent !== undefined) {
			task.openDispatches.delete(space);
			task.namedWinner = dispatch.assignedAgent;
			this.checkWinner(task);
			this.milestone(task, "dispatched");
			return;
		}
		task.openDispatches.add(space);
		task.respondBy = Date.parse(dispatch.respondBy);
		if (dispatch.refine !== undefined) {
			task.refine = {
				agents: new Set(dispatch.refine.agents),
				respondBy: Date.parse(dispatch.refine.respondBy),
			};
		}
		this.milestone(task, "dispatched");
	}

	// An answer: the first one counts as a step; one written at or after respondBy is late,
	// unless the agent was asked for a precise offer and answered before the refinement's
	// respondBy. The dispatch that asks comes through a feed space, which syncs apart from the
	// offer intake: an answer late by respondBy from an agent not known to be asked is judged
	// again after the grace period
	private offer(task: ObservedTask, agent: Did, writtenAt: string | undefined) {
		this.milestone(task, "firstAnswer");
		const answeredAt =
			writtenAt === undefined ? this.nowMs() : Date.parse(writtenAt);
		const judge = () => {
			const deadline =
				task.refine?.agents.has(agent) === true
					? task.refine.respondBy
					: task.respondBy;
			if (deadline !== undefined && answeredAt >= deadline) {
				this.anomaly(
					"lateOffer",
					`answer ${answeredAt - deadline} ms after respondBy; the coordinator ignores it`,
					{ author: agent, taskId: task.taskId },
				);
			}
		};
		const lateByRespondBy =
			task.respondBy !== undefined && answeredAt >= task.respondBy;
		if (lateByRespondBy && task.refine?.agents.has(agent) !== true) {
			this.after(this.config.crossSpaceGraceMs, judge);
			return;
		}
		judge();
	}

	// The task's phase. An end phase is final: only the same phase may be written again.
	private taskState(
		task: ObservedTask,
		record: unknown,
		writtenAt: string | undefined,
	): void {
		const state = hivemind.coordinator.taskState.main.parse(record);
		if (task.endPhase !== undefined) {
			if (state.phase !== task.endPhase) {
				this.anomaly(
					"afterEnd",
					`phase ${state.phase} after the end phase ${task.endPhase}`,
					{ taskId: task.taskId },
				);
			}
			return;
		}
		task.assignedAgent ??= state.assignedAgent;

		// Leaving collecting; the coordinator closes the dispatches when it publishes the phase, or
		// in choose mode once the requester selected
		if (state.phase !== "collecting") {
			this.collectionEnded(task, state.phase);
		}

		// An end phase frees the agent, and the task space is followed a little longer
		if (isEndPhase(state.phase)) {
			task.endPhase = state.phase;
			task.endWrittenAt =
				writtenAt === undefined ? undefined : Date.parse(writtenAt);
			this.milestone(task, "ended", state.phase);
			if (task.assignedAgent !== undefined) {
				this.activeTasksOfAgent.get(task.assignedAgent)?.delete(task.taskId);
			}
			this.after(this.config.afterEndFollowMs, () => {
				task.stopWatch?.();
				this.tasks.delete(task.taskId);
			});
		}
	}

	// A dispatch closed by naming a winner names the agent of the signed assignment. The two come
	// through different spaces, so the check waits until both are seen
	private checkWinner(task: ObservedTask): void {
		const { namedWinner, assignedAgent } = task;
		if (
			namedWinner !== undefined &&
			assignedAgent !== undefined &&
			namedWinner !== assignedAgent
		) {
			this.anomaly(
				"wrongWinner",
				`a dispatch names ${namedWinner} as the winner, the assignment ${assignedAgent}`,
				{ taskId: task.taskId },
			);
		}
	}

	// The signed assignment names the winner, who may hold no other active task (ADR-008). It is
	// written before the assigned phase, so in auto mode it is the first sign that collection ended.
	private assignment(task: ObservedTask, record: unknown): void {
		const { agent } = hivemind.coordinator.assignment.main.parse(record);
		task.assignedAgent = agent;
		this.checkWinner(task);
		this.collectionEnded(task, "assigned");
		this.milestone(task, "assigned");
		if (task.endPhase !== undefined) {
			return;
		}
		const active = this.activeTasksOfAgent.get(agent) ?? new Set<TaskId>();
		this.activeTasksOfAgent.set(agent, active);
		active.add(task.taskId);
		// The other task's end phase may still be on its way from its own space
		if (active.size > 1) {
			this.after(this.config.crossSpaceGraceMs, () => {
				const others = [...active].filter((other) => other !== task.taskId);
				if (active.has(task.taskId) && others.length > 0) {
					this.anomaly(
						"agentBusy",
						`assigned while it still holds ${others.join(", ")}`,
						{ author: agent, taskId: task.taskId },
					);
				}
			});
		}
	}

	// The task stopped collecting: once, a step. Its dispatches must be gone after the grace period,
	// except while the requester selects
	private collectionEnded(task: ObservedTask, phase: string): void {
		if (!task.milestones.has("collected")) {
			this.milestone(task, "collected", phase);
		}
		if (phase === "awaitingSelection" || task.dispatchCheckArmed) {
			return;
		}
		task.dispatchCheckArmed = true;
		this.after(this.config.crossSpaceGraceMs, () => {
			if (task.openDispatches.size > 0) {
				this.anomaly(
					"dispatchLeftOpen",
					`${task.openDispatches.size} dispatch(es) still open ${this.config.crossSpaceGraceMs} ms after the task was ${phase}`,
					{ taskId: task.taskId },
				);
			}
		});
	}

	// Progress written after the task ended, by the agent's own timestamp
	private progress(
		task: ObservedTask,
		agent: Did,
		writtenAt: string | undefined,
	): void {
		if (
			task.endWrittenAt !== undefined &&
			writtenAt !== undefined &&
			Date.parse(writtenAt) > task.endWrittenAt
		) {
			this.anomaly("afterEnd", `progress written after the task ended`, {
				author: agent,
				taskId: task.taskId,
			});
		}
	}

	// * * * * * * * * * * * * * * * * * *
	// Rules and entries
	// * * * * * * * * * * * * * * * * * *

	// Records written by a role that may not write them there (task_lifecycle.md, Rules readers
	// enforce) -> false. The assigned agent is unknown until its assignment arrives, so progress
	// before it cannot be judged.
	private checkWriter(
		place: ProtocolPlace,
		{ author, collection }: RecordChange,
		task: ObservedTask | undefined,
	): boolean {
		const writer = writerOf(place, collection);
		if (writer === undefined) {
			this.anomaly(
				"wrongWriter",
				`${collection} does not belong in the ${place}`,
				{ author, taskId: task?.taskId },
			);
			return false;
		}
		const expected: Did | undefined = {
			coordinator: this.dependencies.coordinator,
			requester: task?.requester,
			assignedAgent: task?.assignedAgent,
			anyone: undefined,
		}[writer];
		if (expected !== undefined && author !== expected) {
			this.anomaly(
				"wrongWriter",
				`${collection} in the ${place} written by someone other than the ${writer}`,
				{ author, taskId: task?.taskId },
			);
			return false;
		}
		return true;
	}

	// The task a record belongs to, known from now on
	private taskOf(taskId: TaskId): ObservedTask {
		let task = this.tasks.get(taskId);
		if (task === undefined) {
			task = { taskId, openDispatches: new Set(), milestones: new Set() };
			this.tasks.set(taskId, task);
		}
		return task;
	}

	// Report a step once, measured from the request (unknown for a task first seen mid-way)
	private milestone(
		task: ObservedTask,
		milestone: TaskMilestone,
		phase?: string,
	): void {
		if (task.milestones.has(milestone)) {
			return;
		}
		task.milestones.add(milestone);
		if (task.requestedAt === undefined) {
			return;
		}
		this.emit({
			type: "timing",
			observedAt: this.nowIso(),
			taskId: task.taskId,
			milestone,
			sinceRequestMs: this.nowMs() - task.requestedAt,
			...(phase === undefined ? {} : { phase }),
		});
	}

	// Report a broken rule
	private anomaly(
		rule: AnomalyRule,
		detail: string,
		about: { author?: Did; taskId?: TaskId },
	): void {
		this.emit({
			type: "anomaly",
			observedAt: this.nowIso(),
			rule,
			detail,
			...(about.author === undefined ? {} : { author: about.author }),
			...(about.taskId === undefined ? {} : { taskId: about.taskId }),
		});
	}

	// Hand an entry on; a failing consumer must not stop the observer
	private emit(entry: ProtocolLogEntry): void {
		try {
			this.dependencies.onEntry(entry);
		} catch (error) {
			this.onError(error);
		}
	}

	// Run later on the observer's clock; stop() or the returned function cancels it
	private after(delayMs: number, callback: () => void): () => void {
		const cancelTimer = this.dependencies.clock.setTimer(
			new Date(this.nowMs() + delayMs),
			() => {
				this.cancelTimers.delete(cancel);
				callback();
			},
		);
		const cancel = () => {
			cancelTimer();
			this.cancelTimers.delete(cancel);
		};
		this.cancelTimers.add(cancel);
		return cancel;
	}

	// Read the observer's clock
	private nowMs(): number {
		return this.dependencies.clock.now().getTime();
	}

	private nowIso(): Datetime {
		return this.dependencies.clock.now().toISOString() as Datetime;
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Log file
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface ProtocolLogFile {
	// Append one entry as one line of JSON
	write(entry: ProtocolLogEntry): void;
	// Flush and close the file
	close(): Promise<void>;
}

// Open a JSON-lines file for the protocol log, appending to what is there
export function openProtocolLogFile(file: string): ProtocolLogFile {
	const stream = createWriteStream(file, { flags: "a" });
	return {
		write: (entry) => {
			stream.write(`${JSON.stringify(entry)}\n`);
		},
		close: () =>
			new Promise<void>((resolve, reject) => {
				stream.end((error?: Error | null) =>
					error ? reject(error) : resolve(),
				);
			}),
	};
}
