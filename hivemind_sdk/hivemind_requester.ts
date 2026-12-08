import { TID } from "@atproto/common-web";
import { l } from "@atproto/lex";
import * as hivemind from "../core/protocol/generated/com/hivemind-network.js";
import {
	type RecordChange,
	SpaceAccessDeniedError,
} from "../core/protocol/interfaces/internal/atproto_gateway.js";
import type {
	RequesterClient,
	RequesterClientOptions,
	TaskHandle,
} from "../core/protocol/interfaces/internal/client_lib.js";
import { isEndPhase } from "../core/protocol/interfaces/internal/task_phases.js";
import type {
	AgentProgress,
	Assignment,
	Did,
	Registration,
	SpaceRef,
	TaskId,
	TaskState,
	TypedObject,
} from "../core/protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../core/protocol/protocol_config/coordinator_service.js";
import {
	createTaskId,
	requestIntakeSpaceRef,
	taskSpaceRef,
} from "../core/protocol/protocol_config/space_definition.js";
import {
	moduleForPayload,
	taskTypeOf,
} from "../core/protocol/type_definition/task_types/task_index.js";
import {
	DEFAULT_TASK_FOLLOWING_CONFIG,
	type TaskFollowingConfig,
} from "./task_following_config.js";

// The requester side of the SDK (K3, K6): register with the coordinator, write a request into its
// request intake, and follow the task through a TaskHandle on the task space: state, ranked
// options, assignment and progress; select an option or cancel. Only AtprotoGateway is used, so
// the same code runs on a PDS and on the in-memory network.
// Used by: requester applications such as the demo rider, tests/coordinator/published_identity.test.ts
// Not checked here: the assignment's attestation. The agent verifies it before acting (K5).

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Collections the requester writes or reads in the request intake and the task space
const REQUEST_COLLECTION = hivemind.requester.request.$nsid;
const SELECTION_COLLECTION = hivemind.requester.selection.$nsid;
const STATE_COLLECTION = hivemind.coordinator.taskState.$nsid;
const ASSIGNMENT_COLLECTION = hivemind.coordinator.assignment.$nsid;
const PROGRESS_COLLECTION = hivemind.agent.progress.$nsid;

// Record key of the task state, the assignment and the selection, one each per task space
// (coordinator/taskState.json, coordinator/assignment.json, requester/selection.json: key literal:self)
const SELF_RKEY = "self";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Request submission
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The options of RequesterClient.request, as client_lib.ts defines them
type SubmitRequestOptions = NonNullable<
	Parameters<RequesterClient["request"]>[1]
>;

// What a requester keeps of a written request, to follow and cancel it (also after a restart)
export interface SubmittedRequest {
	// Name the task; the requester chose it, so it knows the task space before the coordinator answers
	taskId: TaskId;
	// Address the request record in the request intake; cancelling deletes it
	requestRkey: string;
}

// Check a request and write it from the requester's account into the coordinator's request
// intake -> resolves once the Gateway write completed; the coordinator reads the request on its
// own watch, so this says nothing about whether the coordinator accepted it
export async function submitRequest(
	dependencies: Omit<RequesterClientOptions, "gateway"> & {
		gateway: Pick<RequesterClientOptions["gateway"], "putSpaceRecord">;
	},
	payload: unknown,
	options: SubmitRequestOptions = {},
): Promise<SubmittedRequest> {
	const { gateway, coordinator, now = () => new Date() } = dependencies;
	const { selectionMode, maxWaitMs, widestSearch } = options;

	// Match the SDK's two selection modes; the lexicon's knownValues are open to future values
	if (
		selectionMode !== undefined &&
		selectionMode !== "auto" &&
		selectionMode !== "choose"
	) {
		throw new Error("submitRequest: selectionMode must be auto or choose");
	}

	// Validate the full record before writing. The open payload union also needs the checks of its
	// task type, which the task type's module adds (e.g. pickup and dropoff differ for a ride).
	const taskId = createTaskId();
	const request = hivemind.requester.request.main.parse({
		$type: REQUEST_COLLECTION,
		taskId,
		payload,
		...(selectionMode === undefined ? {} : { selectionMode }),
		...(maxWaitMs === undefined ? {} : { maxWaitMs }),
		...(widestSearch === true ? { widestSearch } : {}),
		createdAt: l.toDatetimeString(now()),
	});
	const taskTypeModule = moduleForPayload(request.payload);
	if (taskTypeModule === undefined) {
		throw new Error(
			`submitRequest: unsupported task type ${taskTypeOf(request.payload)}`,
		);
	}
	taskTypeModule.parseRequest(request.payload);

	// The task ID identifies the task across spaces; the TID identifies this request record
	const requestRkey = TID.nextStr();
	await gateway.putSpaceRecord(
		requestIntakeSpaceRef(coordinator),
		REQUEST_COLLECTION,
		requestRkey,
		l.asUnknown$TypedObject(request),
	);
	return { taskId, requestRkey };
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Requester client
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export class HivemindRequester implements RequesterClient {
	// Act with the requester's Gateway towards one coordinator
	constructor(
		private readonly dependencies: RequesterClientOptions,
		private readonly config: TaskFollowingConfig = DEFAULT_TASK_FOLLOWING_CONFIG,
	) {}

	// Register with the role requester through the coordinator's register procedure, at its
	// service identifier (did#hivemind_coordinator), and check the answer with its lexicon
	async register(): Promise<Registration> {
		const { coordinator, gateway } = this.dependencies;
		const registration = await gateway.callProcedure(
			coordinatorServiceId(coordinator),
			hivemind.coordinator.register.$nsid,
			{ role: "requester" },
		);
		return hivemind.coordinator.defs.registration.parse(registration);
	}

	// Write the request, then return a handle that already follows the task space
	async request(
		payload: TypedObject,
		options?: SubmitRequestOptions,
	): Promise<RequesterTask> {
		const submitted = await submitRequest(this.dependencies, payload, options);
		return RequesterTask.follow(this.dependencies, submitted, this.config);
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Task handle
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

type Listener<T> = (value: T) => void;

// TaskHandle on the task space. Records arrive in order per writer only, so the coordinator's
// state, the assignment and the agent's progress can arrive in any order relative to each other.
export class RequesterTask implements TaskHandle {
	// Name the task this handle follows
	readonly taskId: TaskId;
	// Resolve after the task space's first sync; a watch failure other than "no access yet" rejects it
	readonly ready: Promise<void>;
	private readonly space: SpaceRef;

	// Latest valid records, handed to every new listener
	private state?: TaskState;
	private assignment?: Assignment;
	private progress?: AgentProgress;
	// Progress that arrived before the assignment named its agent, with its author
	private pendingProgress: { author: Did; progress: AgentProgress }[] = [];

	private readonly stateListeners = new Set<Listener<TaskState>>();
	private readonly assignmentListeners = new Set<Listener<Assignment>>();
	private readonly progressListeners = new Set<Listener<AgentProgress>>();

	// Watch and retry machinery: stop the watch, cut a retry wait short, remember a running delete
	private stopWatching?: () => void;
	private wakeRetry?: () => void;
	private closed = false;
	private cancellation?: Promise<void>;

	// * * * * * * * * * * * * * * * * * *
	// Following the task space
	// * * * * * * * * * * * * * * * * * *

	// Start following at once, so callers can use the handle (and cancel) before the first sync
	private constructor(
		private readonly dependencies: RequesterClientOptions,
		private readonly submitted: SubmittedRequest,
		private readonly config: TaskFollowingConfig,
	) {
		this.taskId = submitted.taskId;
		this.space = taskSpaceRef(dependencies.coordinator, this.taskId);
		this.ready = this.startWatching();
		// Keep a failure nobody awaits from becoming an unhandled rejection; ready still reports it
		void this.ready.catch(() => {});
	}

	// Follow a submitted request; also re-follows a request after a restart, given its task ID and
	// record key
	static follow(
		dependencies: RequesterClientOptions,
		submitted: SubmittedRequest,
		config: TaskFollowingConfig = DEFAULT_TASK_FOLLOWING_CONFIG,
	): RequesterTask {
		return new RequesterTask(dependencies, submitted, config);
	}

	// Follow the task space, retrying while it refuses the requester. The intake write can finish
	// before the coordinator has created the task space and added the requester, so the first try
	// waits a little and a refusal is expected at first; any other failure rejects ready.
	private async startWatching(): Promise<void> {
		await this.waitToRetry(this.config.firstTryDelayMs);
		let delayMs = this.config.firstRetryDelayMs;
		while (!this.closed) {
			try {
				const stop = await this.dependencies.gateway.watchSpace(
					this.space,
					(change) => this.receive(change),
				);
				// Closed while the first sync ran: release the watch right away
				if (this.closed) {
					stop();
				} else {
					this.stopWatching = stop;
					this.closeIfFinished();
				}
				return;
			} catch (error) {
				if (this.closed) {
					return;
				}
				if (!(error instanceof SpaceAccessDeniedError)) {
					throw error;
				}

				// Wait with a doubling delay
				await this.waitToRetry(delayMs);
				delayMs = Math.min(delayMs * 2, this.config.maxRetryDelayMs);
			}
		}
	}

	// Wait before a try; close() cuts the wait short
	private async waitToRetry(delayMs: number): Promise<void> {
		if (this.closed || delayMs <= 0) {
			return;
		}
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, delayMs);
			this.wakeRetry = () => {
				clearTimeout(timer);
				resolve();
			};
		});
		this.wakeRetry = undefined;
	}

	// * * * * * * * * * * * * * * * * * *
	// Listeners
	// * * * * * * * * * * * * * * * * * *

	// Listen to every new task state, starting with the latest one
	onState(listener: Listener<TaskState>): () => void {
		return this.subscribe(this.stateListeners, listener, this.state);
	}

	// Listen to the assignment, which the coordinator writes once
	onAssignment(listener: Listener<Assignment>): () => void {
		return this.subscribe(this.assignmentListeners, listener, this.assignment);
	}

	// Listen to the assigned agent's progress, starting with the latest report
	onProgress(listener: Listener<AgentProgress>): () => void {
		return this.subscribe(this.progressListeners, listener, this.progress);
	}

	// Hand the latest value to a new listener; after close() only that value, no later ones
	private subscribe<T>(
		listeners: Set<Listener<T>>,
		listener: Listener<T>,
		latest: T | undefined,
	): () => void {
		if (latest !== undefined) {
			listener(latest);
		}
		if (!this.closed) {
			listeners.add(listener);
		}
		return () => listeners.delete(listener);
	}

	// * * * * * * * * * * * * * * * * * *
	// Selection and cancellation
	// * * * * * * * * * * * * * * * * * *

	// Pick one of the ranked options (choose mode) by writing requester.selection into the task
	// space. Checked here first, on the requester's clock (now), so the caller learns at once; the
	// coordinator decides in the end, on its own clock.
	async select(optionId: string): Promise<void> {
		const state = this.state;
		const now = this.dependencies.now?.() ?? new Date();
		if (this.closed || state?.phase !== "awaitingSelection") {
			throw new Error("select: the task is not awaiting a selection");
		}
		if (state.selectBy !== undefined && now > new Date(state.selectBy)) {
			throw new Error("select: the selection deadline has passed");
		}
		if (!state.options?.some((option) => option.optionId === optionId)) {
			throw new Error(`select: unknown option ${optionId} for this task`);
		}
		const selection = hivemind.requester.selection.main.parse({
			$type: SELECTION_COLLECTION,
			optionId,
			createdAt: l.toDatetimeString(now),
		});
		await this.dependencies.gateway.putSpaceRecord(
			this.space,
			SELECTION_COLLECTION,
			SELF_RKEY,
			l.asUnknown$TypedObject(selection),
		);
	}

	// Delete the request record, which cancels the task. Calls while a delete runs share it; a
	// failed delete can be tried again.
	cancel(): Promise<void> {
		const { coordinator, gateway } = this.dependencies;
		this.cancellation ??= gateway
			.deleteSpaceRecord(
				requestIntakeSpaceRef(coordinator),
				REQUEST_COLLECTION,
				this.submitted.requestRkey,
			)
			.catch((error) => {
				this.cancellation = undefined;
				throw error;
			});
		return this.cancellation;
	}

	// * * * * * * * * * * * * * * * * * *
	// Closing
	// * * * * * * * * * * * * * * * * * *

	// Stop following the task: end the watch or a pending retry and drop the listeners. The last
	// records stay available to new listeners.
	close(): void {
		this.closed = true;
		this.wakeRetry?.();
		this.stopWatching?.();
		this.stopWatching = undefined;
		this.pendingProgress = [];
		this.stateListeners.clear();
		this.assignmentListeners.clear();
		this.progressListeners.clear();
	}

	// Close once the task reached an end phase and every record it still needs has arrived
	private closeIfFinished(): void {
		const state = this.state;
		if (!this.stopWatching || !state || !isEndPhase(state.phase)) {
			return;
		}
		// The assignment comes in a separate record and may still be on its way
		if (state.assignedAgent !== undefined && this.assignment === undefined) {
			return;
		}
		// A cancelled assigned task can still have progress already written by the agent but not
		// synced yet. watchSpace orders each writer separately and exposes no full-round boundary,
		// so only the caller can decide when it has seen enough and close this exceptional case.
		if (state.phase === "cancelled" && state.assignedAgent !== undefined) {
			return;
		}
		// The assigned agent reports completed or failed; wait until that report has arrived. A
		// failure the coordinator decided has no report to wait for: it says so in failureReason
		// (agentDidNotStart, ADR-010; agentAbandoned, ADR-024; offersNotRankable, before any
		// assignment). A failure without a reason, from a coordinator that does not write one,
		// waits as one the agent reported.
		const reportedByAgent =
			state.phase === "completed" ||
			(state.phase === "failed" &&
				(state.failureReason === undefined ||
					state.failureReason === "agentReported"));
		if (
			reportedByAgent &&
			state.assignedAgent !== undefined &&
			this.progress?.status !== state.phase
		) {
			return;
		}
		this.close();
	}

	// * * * * * * * * * * * * * * * * * *
	// Receiving records
	// * * * * * * * * * * * * * * * * * *

	// Sort a task-space change: progress (record key a TID, agent/progress.json) or one of the
	// coordinator's own records. A space grants access per space, not per collection, so records
	// written by the wrong role are dropped (task_lifecycle.md, Rules readers enforce).
	private receive(change: RecordChange): void {
		const { action, author, collection, record, rkey, space } = change;
		if (
			this.closed ||
			action === "delete" ||
			record === undefined ||
			record.$type !== collection ||
			(space !== undefined && space !== this.space)
		) {
			return;
		}
		if (collection === PROGRESS_COLLECTION && TID.is(rkey)) {
			this.receiveProgress(author, record);
		} else if (author === this.dependencies.coordinator && rkey === SELF_RKEY) {
			this.receiveCoordinatorRecord(collection, record);
		}
		this.closeIfFinished();
	}

	// Take the coordinator's task state or assignment, then release progress held back for the
	// agent they name
	private receiveCoordinatorRecord(
		collection: string,
		record: TypedObject,
	): void {
		// Task state: every valid version replaces the last one
		if (collection === STATE_COLLECTION) {
			const state = hivemind.coordinator.taskState.main.safeParse(record);
			if (state.success) {
				this.state = state.value;
				for (const listener of this.stateListeners) {
					listener(state.value);
				}
			}
		}

		// Assignment: written once, and only valid for this task and this requester
		if (collection === ASSIGNMENT_COLLECTION && this.assignment === undefined) {
			const assignment = hivemind.coordinator.assignment.main.safeParse(record);
			if (
				assignment.success &&
				assignment.value.taskId === this.taskId &&
				assignment.value.requester === this.dependencies.gateway.did
			) {
				this.assignment = assignment.value;
				for (const listener of this.assignmentListeners) {
					listener(assignment.value);
				}
			}
		}

		// Space sync orders each writer separately, so the agent's progress may have come first
		const agent = this.assignedAgent;
		if (agent !== undefined) {
			const pending = this.pendingProgress;
			this.pendingProgress = [];
			for (const { author, progress } of pending) {
				if (author === agent) {
					this.publishProgress(progress);
				}
			}
		}
	}

	// Name the agent whose progress counts: from the assignment, or from the state if that came first
	private get assignedAgent(): Did | undefined {
		return this.assignment?.agent ?? this.state?.assignedAgent;
	}

	// Take a progress report from the assigned agent; hold it back while no agent is known yet
	private receiveProgress(author: Did, record: TypedObject): void {
		const agent = this.assignedAgent;
		if (agent !== undefined && author !== agent) {
			return;
		}
		const progress = hivemind.agent.progress.main.safeParse(record);
		if (!progress.success) {
			return;
		}
		if (agent === undefined) {
			this.pendingProgress.push({ author, progress: progress.value });
		} else {
			this.publishProgress(progress.value);
		}
	}

	// Keep a report as the latest one and tell every progress listener
	private publishProgress(progress: AgentProgress): void {
		this.progress = progress;
		for (const listener of this.progressListeners) {
			listener(progress);
		}
	}
}
