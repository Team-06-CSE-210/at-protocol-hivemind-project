import { l } from "@atproto/lex";
import * as hivemind from "../../protocol/generated/com/hivemind-network.js";
import type { RecordChange } from "../../protocol/interfaces/internal/atproto_gateway.js";
import type { AttestationSigner } from "../../protocol/interfaces/internal/attestation.js";
import type { MatchingEngine } from "../../protocol/interfaces/internal/matching_engine.js";
import type { RequestRouter } from "../../protocol/interfaces/internal/request_router.js";
import type { SpaceService } from "../../protocol/interfaces/internal/space_service.js";
import type {
	CoordinatorStores,
	TaskRecord,
} from "../../protocol/interfaces/internal/stores.js";
import {
	isEndPhase,
	type TaskPhase,
} from "../../protocol/interfaces/internal/task_phases.js";
import type {
	AgentOffer,
	Assignment,
	Did,
	Nsid,
	OfferOption,
	RankedOption,
	RequesterRequest,
	RoundTask,
	ScoringCriterion,
	TaskId,
	TaskState,
	TypedObject,
} from "../../protocol/interfaces/internal/types.js";
import {
	type AnyTaskTypeModule,
	taskTypeModules,
	taskTypeOf,
} from "../../protocol/type_definition/task_types/task_index.js";
import type { TasksConfig } from "../config/tasks_config.js";
import { isActiveRequester } from "../library/access_rules.js";
import type { Clock } from "../library/clock.js";
import {
	optionIdFor,
	selectCriteria,
	toRankCandidates,
} from "../library/scoring.js";
import {
	batchSize,
	canChangePhase,
	everyEligibleAgentAnswered,
	nextRoundAt,
	phaseAfterCollection,
	rankCandidates,
	respondBy,
	retryDelayMs,
	selectBy,
} from "../library/task_rules.js";
import { agentMayReadFeed, requesterMayPostIntoFeed } from "./access_checks.js";
import { AgentStatusIndex } from "./agent_status_index.js";
import type { BillingRuntime } from "./billing.js";
import { LoadMonitor } from "./load_monitor.js";

// Runs every task through its lifecycle (core/protocol/interfaces/external/task_lifecycle.md):
// reads requests and offers from the intakes, routes, dispatches, ranks, assigns and follows the
// task space until an end phase. What to decide is in library/; how spaces work is the space
// service's business.
//
// Each task's steps run one after another (a queue per task), so an offer and the deadline that
// closes its task never interleave. With assignment rounds (ADR-012), a task whose collection has
// ended waits for the next round, which assigns all such tasks at once; the round runs in a queue
// of its own and changes each task in that task's queue. With two-step offers (ADR-013), the end
// of collecting quick offers first asks the agents of the best few for precise ones, as many as
// the load monitor allows. Changes to one intake record are queued by record too, so a
// request deleted right after it was written still finds its task.
//
// Dispatches are pre-filtered (ADR-017): each names the agents that may answer, those that fit
// the task best by the status they report into the offer intake (AgentStatusIndex), as many as
// the task type's batch and the load allow. While none of them takes the task, the next batch
// asks more, up to searchBatches; then the task ends in noOffers. With assignment rounds each
// batch lasts until a round, also one that finds no agent to add: the search widens only after
// a round that could not assign the task.
//
// The network timings, assignment rounds and the feeds' answer windows, can be stretched at runtime
// (setTimingScale, ADR-020), for a simulation that runs faster or slower than its reference speed.
//
// Every state change is stored first, marked as not yet published, and then published: the space
// writes and billing the state implies, all idempotent (commit, sync, publish). Writes that fail
// are tried again after a growing delay, and at the next start(), until they succeed. Deadlines
// do not wait for the spaces.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Types
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface TaskRunnerDependencies {
	stores: CoordinatorStores;
	spaces: SpaceService;
	router: RequestRouter;
	matching: MatchingEngine;
	signer: AttestationSigner;
	billing: BillingRuntime;
	clock: Clock;
	// Supported task types; default: every module in task_types/task_index.ts
	modules?: ReadonlyMap<Nsid, AnyTaskTypeModule>;
	// Errors of background steps (a failed write, a broken module); default: console.error
	onError?: (error: unknown) => void;
}

// What a task needs while it runs, besides its stored record
interface RunningTask {
	cancelTimer?: () => void;
	stopWatching?: () => void;
	// When this process began to follow the task space: its first sync has delivered every
	// record written before, progress included (ADR-010)
	followedAt?: number;
	// Since when the assigned agent, after it had started, says it is available again: it may
	// have dropped the task (ADR-024). Cleared by its next progress or busy status
	availableSince?: number;
}

// A task whose writes failed: how often so far, and the timer of the next attempt
interface PendingRetry {
	failedAttempts: number;
	cancel?: () => void;
}

interface PendingOfferChange extends PendingRetry {
	change: RecordChange;
	arrival: number;
	answerKey?: string;
	// When the change arrived, in ms; it can only matter for maxAnswerWindowMs after that
	arrivedAt: number;
}

type StoredOffer = TaskRecord["offers"][number];

// What collection gave a task: its accepted offers ranked best first, and what ranking needs again
interface RankedCollection {
	module: AnyTaskTypeModule;
	criteria: ScoringCriterion[];
	// The offers that count (countingOffers)
	ranked: RankedOption[];
	// The fallback offers (fallbackOffers), ranked among themselves
	fallback: RankedOption[];
	offerByOption: Map<string, StoredOffer>;
	parsedOfferByOption: Map<string, unknown>;
}

// The queue the assignment rounds run in, apart from every task's
const ROUND_QUEUE = "assignment round";

// Agents one dispatch may ask for precise offers: the maxLength of refinement.agents in the
// dispatch lexicon (coordinator/dispatch.json)
const MAX_REFINE_AGENTS = 100;
// Agents one dispatch may name as candidates: the maxLength of candidates in the same lexicon
const MAX_CANDIDATES = 500;

// Record names from the generated lexicon code
const REQUEST_COLLECTION = hivemind.requester.request.$nsid;
const OFFER_COLLECTION = hivemind.agent.offer.$nsid;
const SELECTION_COLLECTION = hivemind.requester.selection.$nsid;
const STATUS_COLLECTION = hivemind.agent.status.$nsid;
const PROGRESS_COLLECTION = hivemind.agent.progress.$nsid;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Task Runner
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export class TaskRunner {
	private readonly modules: ReadonlyMap<Nsid, AnyTaskTypeModule>;
	private readonly onError: (error: unknown) => void;
	private readonly running = new Map<TaskId, RunningTask>();
	// Tasks whose writes are tried again; kept apart from running, as ended tasks may need it too
	private readonly retries = new Map<TaskId, PendingRetry>();
	private readonly offerChanges = new Map<string, PendingOfferChange>();
	// The latest arrival per "agent taskId", independent of whether an answer reached storage
	// successfully. Kept only while a change of that agent and task is pending, so the map does not
	// grow with every answer the coordinator has received
	private readonly latestOfferArrival = new Map<string, number>();
	private nextOfferArrival = 0;
	// The task each agent is assigned to, until that task ends: an agent holds at most one active
	// task (ADR-008). Rebuilt from the stored tasks at start
	private readonly activeTaskOfAgent = new Map<Did, TaskId>();
	// Queues by task ID, and by "author collection rkey" for intake records
	private readonly queues = new Map<string, Promise<void>>();
	private readonly stopIntakes: Array<() => void> = [];
	// The timer of the next assignment round (ADR-012)
	private cancelRound?: () => void;
	// How many precise offers two-step offers asked for lately (ADR-013); start() rebuilds it from
	// the stored tasks
	private loadMonitor: LoadMonitor;
	// The agents' reported statuses, and how many agents the dispatches named lately (ADR-017).
	// Both in memory: the offer intake replays the statuses, and the count starts again at start()
	private readonly statuses: AgentStatusIndex;
	private candidateMonitor: LoadMonitor;
	// The collecting tasks that still wait for the refinement decision, with their task type: the
	// demand the load monitor shares its budget between (ADR-013). Kept as tasks are stored
	// (commit, refineIfNeeded) and rebuilt at start, so sizing a shortlist reads no store
	private readonly awaitingRefinement = new Map<TaskId, Nsid>();
	private stopped = false;

	// The timings in use: the configured ones, the network timings scaled (setTimingScale)
	private config: TasksConfig;
	private timingPercent = 100;

	constructor(
		private readonly dependencies: TaskRunnerDependencies,
		private readonly configured: TasksConfig,
	) {
		this.config = configured;
		this.modules = dependencies.modules ?? taskTypeModules;
		this.onError = dependencies.onError ?? ((error) => console.error(error));
		this.loadMonitor = this.newLoadMonitor();
		this.statuses = new AgentStatusIndex(
			dependencies.clock,
			configured.statusMaxAgeMs,
		);
		this.candidateMonitor = new LoadMonitor(dependencies.clock);
	}

	// * * * * * * * * * * * * * * * * * *
	// Start and stop
	// * * * * * * * * * * * * * * * * * *

	async start(): Promise<void> {
		const { stores, spaces } = this.dependencies;

		// 1. Resume tasks with work left first, so intake records already handled find their task.
		//    Agents that hold an assigned task count as occupied before anything is assigned, and
		//    the precise offers asked for before the start count against the budget.
		//    A task that fails to resume is tried again on its own; the others go on
		const openTasks = await stores.tasks.listOpen();
		for (const task of openTasks) {
			const { phase, assignedAgent } = task.state;
			if (phase === "assigned" && assignedAgent !== undefined) {
				this.activeTaskOfAgent.set(assignedAgent, task.taskId);
			}
			this.noteRefinementDecision(task);
		}
		this.loadMonitor = this.newLoadMonitor(openTasks);
		this.candidateMonitor = new LoadMonitor(this.dependencies.clock);
		for (const task of openTasks) {
			await this.enqueue(task.taskId, () => this.resume(task.taskId));
		}

		// 2. Follow both intakes; each replays what it holds, and known records are skipped.
		//    Each stop function is kept as soon as it exists, so a failed start leaves nothing subscribed
		try {
			this.stopIntakes.push(
				await spaces.watchRequestIntake((change) => {
					this.handleRequestChange(change).catch(this.onError);
				}),
			);
			this.stopIntakes.push(
				await spaces.watchOfferIntake((change) => {
					this.handleOfferChange(change).catch(this.onError);
				}),
			);
		} catch (error) {
			await this.stop();
			throw error;
		}

		// 3. Assignment rounds, if configured; the first assigns what collected while this process
		//    was down
		this.scheduleRound();
	}

	// Stops following spaces and drops timers; stored tasks resume on the next start()
	async stop(): Promise<void> {
		this.stopped = true;
		this.cancelRound?.();
		this.cancelRound = undefined;
		for (const stopIntake of this.stopIntakes.splice(0)) {
			stopIntake();
		}
		for (const taskId of [...this.running.keys()]) {
			this.release(taskId);
		}
		for (const retry of this.retries.values()) {
			retry.cancel?.();
		}
		this.retries.clear();
		for (const pending of this.offerChanges.values()) {
			pending.cancel?.();
		}
		this.offerChanges.clear();
		this.latestOfferArrival.clear();
		// start() rebuilds them from the stored tasks
		this.activeTaskOfAgent.clear();
		this.awaitingRefinement.clear();
		await Promise.allSettled([...this.queues.values()]);
	}

	// Resolves once every step queued so far has run (tests use it to wait for a task)
	async settled(): Promise<void> {
		while (this.queues.size > 0) {
			await Promise.allSettled([...this.queues.values()]);
		}
	}

	// * * * * * * * * * * * * * * * * * *
	// Intakes
	// * * * * * * * * * * * * * * * * * *

	async handleRequestChange(change: RecordChange): Promise<void> {
		const { author, collection, rkey } = change;
		if (collection !== REQUEST_COLLECTION) {
			return;
		}
		await this.enqueue(recordKey(change), async () => {
			// A deleted request cancels its task
			if (change.action === "delete" || change.record === undefined) {
				const task = await this.dependencies.stores.tasks.findByRecord(
					author,
					collection,
					rkey,
				);
				if (task?.requester === author) {
					await this.enqueue(task.taskId, () => this.cancel(task.taskId));
				}
				return;
			}
			// A request record is read once: a later change to it, even to a new task ID, is ignored
			const consumed = await this.dependencies.stores.tasks.findByRecord(
				author,
				collection,
				rkey,
			);
			if (consumed !== undefined) {
				return;
			}
			const parsed = hivemind.requester.request.main.safeParse(change.record);
			if (!parsed.success) {
				return;
			}
			const request = parsed.value;
			await this.enqueue(request.taskId, () =>
				this.openTask(author, rkey, request),
			);
		});
	}

	async handleOfferChange(change: RecordChange): Promise<void> {
		// An agent's status: kept for the pre-filter (ADR-017), and looked at for the task the
		// agent holds (ADR-024)
		if (!this.stopped && change.collection === STATUS_COLLECTION) {
			if (this.statuses.apply(change)) {
				this.noteStatusOfAssigned(change.author);
			}
			return;
		}
		if (this.stopped || change.collection !== OFFER_COLLECTION) {
			return;
		}
		const key = recordKey(change);
		const replaced = this.offerChanges.get(key);
		replaced?.cancel?.();
		const pending: PendingOfferChange = {
			change: structuredClone(change),
			failedAttempts: 0,
			arrival: ++this.nextOfferArrival,
			arrivedAt: this.dependencies.clock.now().getTime(),
		};
		if (change.action !== "delete") {
			const parsed = hivemind.agent.offer.main.safeParse(change.record);
			if (parsed.success) {
				pending.answerKey = `${change.author} ${parsed.value.taskId}`;
				this.latestOfferArrival.set(pending.answerKey, pending.arrival);
			}
		}
		this.offerChanges.set(key, pending);
		this.forgetArrivalIfUnused(replaced?.answerKey);
		await this.processOfferChange(key, pending);
	}

	// Retry through the record and task queues, so deadlines and newer answers can supersede work
	private async processOfferChange(
		key: string,
		pending: PendingOfferChange,
	): Promise<void> {
		await this.enqueue(key, async () => {
			if (this.stopped || this.offerChanges.get(key) !== pending) {
				return;
			}
			if (this.isOfferRetrySuperseded(pending)) {
				this.forgetOfferChange(key, pending);
				return;
			}
			try {
				await this.applyOfferChange(key, pending);
				this.forgetOfferChange(key, pending);
			} catch (error) {
				this.onError(error);
				if (this.stopped || this.offerChanges.get(key) !== pending) {
					return;
				}
				pending.failedAttempts++;
				// Try again with the delays of ADR-007 while the change can still matter (ADR-009).
				// Offers and withdrawals only count while their task collects, and a task opened
				// before the change arrived stops collecting within maxAnswerWindowMs of it; once
				// the task has stopped collecting, the next attempt does nothing and ends the retries
				const { clock } = this.dependencies;
				const retryAt =
					clock.now().getTime() +
					retryDelayMs(pending.failedAttempts, this.config);
				if (retryAt >= pending.arrivedAt + this.config.maxAnswerWindowMs) {
					this.forgetOfferChange(key, pending);
					return;
				}
				pending.cancel = clock.setTimer(new Date(retryAt), () => {
					pending.cancel = undefined;
					void this.processOfferChange(key, pending);
				});
			}
		});
	}

	// Parse each attempt afresh; only the latest change of this inbox record may reach a task
	private async applyOfferChange(
		key: string,
		pending: PendingOfferChange,
	): Promise<void> {
		const change = pending.change;
		const { author, collection, rkey } = change;
		// A deleted offer is withdrawn
		if (change.action === "delete" || change.record === undefined) {
			const task = await this.dependencies.stores.tasks.findByRecord(
				author,
				collection,
				rkey,
			);
			if (task !== undefined) {
				await this.enqueueOfferChange(task.taskId, key, pending, () =>
					this.withdrawOffer(task.taskId, author, rkey),
				);
			}
			return;
		}
		const parsed = hivemind.agent.offer.main.safeParse(change.record);
		if (!parsed.success) {
			return;
		}
		const offer = parsed.value;
		// An offer record stays with the task it was first written for
		const linked = await this.dependencies.stores.tasks.findByRecord(
			author,
			collection,
			rkey,
		);
		if (linked !== undefined && linked.taskId !== offer.taskId) {
			return;
		}
		await this.enqueueOfferChange(offer.taskId, key, pending, () =>
			this.receiveOffer(offer.taskId, { agent: author, rkey, offer }, pending),
		);
	}

	// The latest change of its inbox record; a newer change (an update or a deletion) replaces it
	private isCurrentOfferChange(pending: PendingOfferChange): boolean {
		return this.offerChanges.get(recordKey(pending.change)) === pending;
	}

	// Only an answer delivered after this one can supersede its retry for the same agent and task
	private isOfferRetrySuperseded(pending: PendingOfferChange): boolean {
		return (
			pending.failedAttempts > 0 &&
			pending.answerKey !== undefined &&
			(this.latestOfferArrival.get(pending.answerKey) ?? pending.arrival) >
				pending.arrival
		);
	}

	// The change is done: applied, superseded or given up. Its arrival stays only while another
	// pending change of the same agent and task needs it to tell whether that one is superseded
	private forgetOfferChange(key: string, pending: PendingOfferChange): void {
		if (this.offerChanges.get(key) === pending) {
			this.offerChanges.delete(key);
		}
		this.forgetArrivalIfUnused(pending.answerKey);
	}

	private forgetArrivalIfUnused(answerKey: string | undefined): void {
		if (answerKey === undefined) {
			return;
		}
		for (const pending of this.offerChanges.values()) {
			if (pending.answerKey === answerKey) {
				return;
			}
		}
		this.latestOfferArrival.delete(answerKey);
	}

	// Return storage failures to the offer retry loop; the general queue reports other task errors
	private async enqueueOfferChange(
		taskId: TaskId,
		key: string,
		pending: PendingOfferChange,
		step: () => Promise<void>,
	): Promise<void> {
		let failure: { error: unknown } | undefined;
		await this.enqueue(taskId, async () => {
			if (this.stopped || this.offerChanges.get(key) !== pending) {
				return;
			}
			try {
				await step();
			} catch (error) {
				failure = { error };
			}
		});
		if (failure) {
			throw failure.error;
		}
	}

	// * * * * * * * * * * * * * * * * * *
	// Collecting
	// * * * * * * * * * * * * * * * * * *

	private async openTask(
		requester: Did,
		requestRkey: string,
		request: RequesterRequest,
	): Promise<void> {
		const { stores, router, clock } = this.dependencies;
		const { taskId } = request;

		// 1. Only new tasks by active requesters; requests do not change once read
		if ((await stores.tasks.get(taskId)) !== undefined) {
			return;
		}
		if (!isActiveRequester(await stores.participants.get(requester))) {
			return;
		}

		// 2. An unsupported task type is not covered; an invalid payload is dropped like any bad record
		const module = this.modules.get(taskTypeOf(request.payload));
		let parsedRequest: unknown;
		if (module !== undefined) {
			try {
				parsedRequest = module.parseRequest(request.payload);
			} catch {
				return;
			}
		}

		// 3. Route: task type and geometry (for a feed that covers whole tasks, every place of the
		//    task: ADR-014), then private-feed allowlists
		const routedFeeds =
			module === undefined
				? []
				: await router.route(
						module.taskType,
						module.routingPoints(parsedRequest),
						await stores.publicIndex.listFeeds(),
						module.servicePoints(parsedRequest),
					);
		const matchedFeeds = [];
		for (const feed of routedFeeds) {
			if (await requesterMayPostIntoFeed(stores, requester, feed)) {
				matchedFeeds.push(feed);
			}
		}

		// 4. The task space exists in every case, so the requester can read the phase. With feeds,
		//    the first batch of agents to ask (ADR-017); a request that keeps an earlier one starts
		//    at the widest. With assignment rounds the batch runs its round even with no agent free
		//    to ask yet: one freed meanwhile is asked by the next. Without, the task ends in noOffers
		//    at once
		const now = clock.now();
		const task: TaskRecord = {
			taskId,
			requester,
			requestRkey,
			request,
			matchedFeeds: matchedFeeds.map((feed) => feed.uri),
			offers: [],
			state: taskState("noCoverage", now),
			published: false,
		};
		if (matchedFeeds.length > 0) {
			const first =
				request.widestSearch === true ? this.config.searchBatches : 1;
			if (!(await this.startBatch(task, first, now))) {
				task.search = {
					batch: this.config.searchBatches,
					batches: this.config.searchBatches,
					candidates: [],
				};
				task.state = withSearch(taskState("noOffers", now), task);
			}
		}

		// 5. Store and publish: task space, dispatches, state; then wait for offers until respondBy
		await this.commit(task);
	}

	private async receiveOffer(
		taskId: TaskId,
		received: StoredOffer,
		pending: PendingOfferChange,
	): Promise<void> {
		const { stores, clock } = this.dependencies;
		const { agent, offer } = received;

		// 1. Only while collecting and before respondBy; once precise offers are asked for, only from
		//    the agents asked, before the refinement's respondBy (ADR-013)
		const task = await stores.tasks.get(taskId);
		if (
			task?.state.phase !== "collecting" ||
			!mayAnswer(task, agent, clock.now())
		) {
			return;
		}

		// 2. Only from agents eligible for one of the task's feeds
		if (!(await this.isEligibleForTask(task, agent))) {
			return;
		}

		// 3. An accept needs a payload that fits the request
		if (offer.decision === "accept" && !this.offerFits(task, offer)) {
			return;
		}
		// Eligibility checks can await a store; do not write if the window ended during them
		if (this.stopped || !mayAnswer(task, agent, clock.now())) {
			return;
		}
		// A later answer, or the record's deletion, may arrive while eligibility checks await storage
		if (
			this.isOfferRetrySuperseded(pending) ||
			!this.isCurrentOfferChange(pending)
		) {
			return;
		}

		// 4. A new offer from the same agent replaces its earlier one
		task.offers = [
			...task.offers.filter((stored) => stored.agent !== agent),
			received,
		];
		await stores.tasks.put(task);

		// 5. Collection ends early once every agent still to answer has: every eligible agent, or
		//    while precise offers are asked for, every agent asked. A change of this record that
		//    arrived meanwhile, also while the eligible agents are read, is queued behind this one
		//    and may withdraw the offer, so wait for it. With assignment rounds the next round sees
		//    it (collectionEnded); only the refinement starts here
		if (
			!(await this.answersComplete(task)) ||
			!this.isCurrentOfferChange(pending)
		) {
			return;
		}
		if (this.roundsRun()) {
			await this.refineIfNeeded(task);
			return;
		}
		await this.endCollection(taskId);
	}

	private async withdrawOffer(
		taskId: TaskId,
		agent: Did,
		rkey: string,
	): Promise<void> {
		const { stores } = this.dependencies;
		const task = await stores.tasks.get(taskId);
		if (task?.state.phase !== "collecting") {
			return;
		}
		task.offers = task.offers.filter(
			(stored) => !(stored.agent === agent && stored.rkey === rkey),
		);
		await stores.tasks.put(task);
	}

	// respondBy passed, or every eligible agent answered: without assignment rounds, the task is
	// assigned (auto mode) or its options offered (choose mode) right away. armedFor: the deadline
	// that called, which must still be the one that ends collection
	private async endCollection(
		taskId: TaskId,
		armedFor?: string,
	): Promise<void> {
		const task = await this.dependencies.stores.tasks.get(taskId);
		if (
			task?.state.phase !== "collecting" ||
			(armedFor !== undefined && collectionDeadline(task) !== armedFor)
		) {
			return;
		}
		// The dispatches are closed when a later phase is published (in choose mode, once the
		// requester selected: publish). The collection deadline stays armed until the next phase is
		// stored (commit re-arms or releases the timer): if storing fails after collection ended
		// early, the deadline still ends it, and an offer that is tried again after respondBy
		// cannot. If the deadline fires meanwhile, it finds the task moved on
		// Two-step offers: the agents of the best quick offers are asked for precise ones first;
		// their deadline (or their answers) end collection then
		if (await this.refineIfNeeded(task)) {
			return;
		}
		const collected = await this.rankCollection(task);
		if (collected === undefined) {
			return;
		}
		if (task.request.selectionMode === "choose") {
			await this.offerOptions(task, collected);
			return;
		}
		// Auto mode: the best option from an agent that is still free wins; a fallback offer only
		// once no offer that counts is left
		await this.assign(task, rankedOffers(collected));
	}

	// Rank the accepted offers that count (countingOffers), and apart from them the fallback
	// offers (fallbackOffers); option IDs follow their order of arrival, those that count first.
	// Rejects with what the ranking rejects with
	private async rankAccepted(task: TaskRecord): Promise<RankedCollection> {
		const { matching } = this.dependencies;
		const module = this.moduleOf(task);
		const counting = countingOffers(task);
		const accepted = [...counting, ...fallbackOffers(task)];
		const request = this.requestOf(task);
		const candidates = accepted.map((stored, index) => ({
			optionId: optionIdFor(index),
			payload: module.parseOffer(offerPayload(stored), request),
		}));
		const criteria = selectCriteria(
			task.matchedFeeds.map(() => undefined),
			module.defaultCriteria,
		);
		const rank = async (part: typeof candidates) =>
			part.length === 0
				? []
				: await matching.rank(criteria, toRankCandidates(part, module));
		return {
			module,
			criteria,
			ranked: await rank(candidates.slice(0, counting.length)),
			fallback: await rank(candidates.slice(counting.length)),
			offerByOption: new Map(
				accepted.map((stored, index) => [optionIdFor(index), stored]),
			),
			parsedOfferByOption: new Map(
				candidates.map(({ optionId, payload }) => [optionId, payload]),
			),
		};
	}

	// The ranked collection a task's end goes on with. Without an accepted offer the task ends in
	// noOffers, with offers that cannot be ranked in failed; undefined then
	private async rankCollection(
		task: TaskRecord,
	): Promise<RankedCollection | undefined> {
		// A ranking that throws (invalid criteria or feature values) ends the task as failed. It would
		// throw again on every retry of the deadline, so the task would otherwise never end.
		let collected: RankedCollection;
		try {
			collected = await this.rankAccepted(task);
		} catch (error) {
			// Store the end phase before calling the error reporter, which may throw. The ranking
			// error is reported even if storing fails; that error then reaches onError on its own
			try {
				await this.finish(task, "failed", "offersNotRankable");
			} finally {
				this.onError(error);
			}
			return undefined;
		}

		// Nothing to choose from, not even a fallback: ask more agents, or end in noOffers
		if (
			phaseAfterCollection(
				task.request.selectionMode,
				collected.ranked.length + collected.fallback.length,
			) === "noOffers"
		) {
			await this.widenOrFinish(task);
			return undefined;
		}
		return collected;
	}

	// Choose mode: the requester picks before selectBy, among agents that are still free and may
	// still read one of the task's feeds; assign() checks both again after the selection. The
	// fallback offers are the options only where none of the offers that count is left
	private async offerOptions(
		task: TaskRecord,
		collected: RankedCollection,
	): Promise<void> {
		const { taskId } = task;
		const { module, offerByOption, parsedOfferByOption } = collected;
		const options: OfferOption[] = [];
		for (const tier of [collected.ranked, collected.fallback]) {
			if (options.length > 0) {
				break;
			}
			for (const { optionId, score } of tier) {
				const stored = offerByOption.get(optionId);
				if (
					stored === undefined ||
					this.isOccupied(stored.agent, taskId) ||
					!(await this.isEligibleForTask(task, stored.agent))
				) {
					continue;
				}
				options.push({
					optionId,
					agent: stored.agent,
					score,
					headline: module.headline(parsedOfferByOption.get(optionId)),
					terms: offerPayload(stored),
				});
			}
		}
		if (options.length === 0) {
			await this.widenOrFinish(task);
			return;
		}
		const now = this.dependencies.clock.now();
		task.state = {
			...taskState("awaitingSelection", now),
			options,
			selectBy: l.toDatetimeString(selectBy(now, this.config)),
		};
		await this.commit(task);
	}

	// * * * * * * * * * * * * * * * * * *
	// Two-step offers (ADR-013)
	// * * * * * * * * * * * * * * * * * *

	// Once the quick offers are in: ask the agents of the best ones for precise offers, as many as
	// the load monitor allows. True if the task now waits for them. Asked once per task; with no
	// budget left the decision is kept as asking no one, and the quick offers decide
	private async refineIfNeeded(task: TaskRecord): Promise<boolean> {
		const { stores, clock } = this.dependencies;
		if (task.refinement !== undefined || task.state.phase !== "collecting") {
			return false;
		}
		const module = this.moduleOf(task);
		const profile = module.refinement;
		const quickAgents = new Set(
			task.offers
				.filter(
					({ offer }) =>
						offer.decision === "accept" && offer.precision === "quick",
				)
				.map(({ agent }) => agent),
		);
		if (profile === undefined || quickAgents.size === 0) {
			return false;
		}

		// 1. Every accepted offer ranked. Offers the ranking cannot score are left to the end of
		//    collection, which ends the task as failed
		let collected: RankedCollection;
		try {
			collected = await this.rankAccepted(task);
		} catch {
			return false;
		}

		// 2. The best quick offers, from agents still free and eligible, as many as the budget
		//    allows. The shortlist is sized and reserved in one step, so a task of the same type
		//    that sizes its own while this one checks eligibility sees the budget spent; what is
		//    not used goes back. A dispatch names at most MAX_REFINE_AGENTS
		const waiting = this.tasksAwaitingRefinement(module.taskType);
		const size = Math.min(
			MAX_REFINE_AGENTS,
			this.loadMonitor.shortlistSize(module.taskType, profile, waiting),
		);
		const settle = this.loadMonitor.reserve(module.taskType, size);
		const agents: Did[] = [];
		try {
			for (const { agent } of rankedOffers(collected)) {
				if (agents.length >= size) {
					break;
				}
				if (
					quickAgents.has(agent) &&
					!this.isOccupied(agent, task.taskId) &&
					(await this.isEligibleForTask(task, agent))
				) {
					agents.push(agent);
				}
			}
		} catch (error) {
			settle(0);
			throw error;
		}
		settle(agents.length);

		// 3. Asked: the dispatches name them, and they answer until the refinement's respondBy.
		//    No one asked: kept quietly, nothing for the spaces to show
		const now = clock.now();
		task.refinement = {
			agents,
			respondBy: l.toDatetimeString(
				new Date(now.getTime() + profile.refineWindowMs),
			),
		};
		if (agents.length === 0) {
			await stores.tasks.put(task);
			this.noteRefinementDecision(task);
			return false;
		}
		await this.commit(task);
		return true;
	}

	// A load monitor that counts the precise offers the open tasks asked for in the last minute:
	// after a restart those still count against the budget. A task knows whom it asked, and when
	// (its refinement's respondBy less the window). Tasks that ended since are not open and go
	// uncounted; most tasks that asked are assigned, and still open, a minute later
	private newLoadMonitor(openTasks: TaskRecord[] = []): LoadMonitor {
		const monitor = new LoadMonitor(
			this.dependencies.clock,
			this.config.refinementBudgetsPerMinute,
		);
		for (const { request, refinement } of openTasks) {
			const taskType = taskTypeOf(request.payload);
			const profile = this.modules.get(taskType)?.refinement;
			if (profile !== undefined && refinement !== undefined) {
				monitor.record(
					taskType,
					refinement.agents.length,
					new Date(Date.parse(refinement.respondBy) - profile.refineWindowMs),
				);
			}
		}
		return monitor;
	}

	// The quick offers' deadline passed with rounds: start the refinement; the round ends collection
	private async startRefinement(taskId: TaskId): Promise<void> {
		const task = await this.dependencies.stores.tasks.get(taskId);
		if (task !== undefined) {
			await this.refineIfNeeded(task);
		}
	}

	// Tasks of the task type that collect and wait for the refinement decision: the demand the
	// load monitor shares its budget between
	private tasksAwaitingRefinement(taskType: Nsid): number {
		let waiting = 0;
		for (const waitingType of this.awaitingRefinement.values()) {
			if (waitingType === taskType) {
				waiting++;
			}
		}
		return waiting;
	}

	// A task was stored: it waits for the refinement decision while it collects without one
	private noteRefinementDecision(task: TaskRecord): void {
		if (task.state.phase === "collecting" && task.refinement === undefined) {
			this.awaitingRefinement.set(
				task.taskId,
				taskTypeOf(task.request.payload),
			);
		} else {
			this.awaitingRefinement.delete(task.taskId);
		}
	}

	// Every agent still to answer has: the agents asked for precise offers while they are asked,
	// else the candidates the dispatches name (ADR-017), or for a task without, every eligible agent
	private async answersComplete(task: TaskRecord): Promise<boolean> {
		if (isRefining(task)) {
			return preciseAnswersComplete(task);
		}
		// A batch that asks no one (with assignment rounds, none was free yet) waits for no answer:
		// the next round ends it
		if (task.search?.candidates.length === 0) {
			return true;
		}
		return everyEligibleAgentAnswered(
			task.search === undefined
				? await this.eligibleAgents(task)
				: new Set(task.search.candidates),
			new Set(task.offers.map(({ agent }) => agent)),
		);
	}

	// * * * * * * * * * * * * * * * * * *
	// Network timings (ADR-020)
	// * * * * * * * * * * * * * * * * * *

	// Stretch the network timings to percent of the configured ones: the interval of the
	// assignment rounds and, for batches started from now on, the feeds' answer windows. The next
	// round moves to the next multiple of the new interval. The selection and start windows, the
	// refinement's window (the agents' own look-ups) and the retries stay as configured
	setTimingScale(percent: number): {
		percent: number;
		assignmentIntervalMs: number;
	} {
		if (!Number.isInteger(percent) || percent < 10 || percent > 10_000) {
			throw new RangeError(
				`A timing scale is 10 to 10000 percent, not ${percent}`,
			);
		}
		this.timingPercent = percent;
		// Rounds stay on (at least 1 ms apart) when they run, and off when configured off
		const configuredMs = this.configured.assignmentIntervalMs;
		this.config = {
			...this.configured,
			assignmentIntervalMs:
				configuredMs > 0
					? Math.max(1, Math.round((configuredMs * percent) / 100))
					: 0,
		};
		if (this.cancelRound !== undefined) {
			this.cancelRound();
			this.cancelRound = undefined;
			this.scheduleRound();
		}
		return { percent, assignmentIntervalMs: this.config.assignmentIntervalMs };
	}

	// * * * * * * * * * * * * * * * * * *
	// Assignment rounds (ADR-012)
	// * * * * * * * * * * * * * * * * * *

	// Whether tasks wait for assignment rounds
	private roundsRun(): boolean {
		return this.config.assignmentIntervalMs > 0;
	}

	// The next round at the next multiple of assignmentIntervalMs since 1970, so whoever knows the
	// interval knows when rounds run. Rounds never overlap: they share one queue. after: the time
	// of the round that just ran; the next one comes later than that even if its timer fired a
	// moment early, or the same round would run twice and widen every search by two batches
	private scheduleRound(after?: Date): void {
		if (this.stopped || !this.roundsRun()) {
			return;
		}
		const { clock } = this.dependencies;
		const now = clock.now();
		const at = nextRoundAt(
			after !== undefined && after > now ? after : now,
			this.config.assignmentIntervalMs,
		);
		this.cancelRound = clock.setTimer(at, () => {
			this.cancelRound = undefined;
			this.scheduleRound(at);
			this.enqueue(ROUND_QUEUE, () => this.runRound()).catch(this.onError);
		});
	}

	// One round: every task whose collection has ended is assigned at once. Auto mode first, all
	// together: one offer per task, each agent once, best over the round (MatchingEngine.assignRound).
	// Then choose mode: the options leave out the agents auto mode just took. Each task changes in
	// its own queue, so offers and cancellations never interleave with the round
	private async runRound(): Promise<void> {
		const { stores, clock } = this.dependencies;
		if (this.stopped) {
			return;
		}

		// 1. The tasks whose collection has ended, ranked each in its own queue; one without an
		//    accepted offer ends in noOffers there, one whose offers cannot be ranked in failed.
		//    In its queue each is checked again (ended): an answer withdrawn meanwhile can reopen
		//    it until its deadline, and the next round sees it then
		const now = clock.now();
		const ready: TaskRecord[] = [];
		for (const task of await stores.tasks.listOpen()) {
			if (await this.collectionEnded(task, now)) {
				ready.push(task);
			}
		}
		const collectedByTask = new Map<TaskId, RankedCollection>();
		await Promise.all(
			ready.map(({ taskId }) =>
				this.enqueue(taskId, async () => {
					const task = await this.ended(taskId);
					if (task === undefined || (await this.refineIfNeeded(task))) {
						return;
					}
					const collected = await this.rankCollection(task);
					if (collected !== undefined) {
						collectedByTask.set(taskId, collected);
					}
				}),
			),
		);

		// 2. Auto mode: the round's plan, then each task assigned in its own queue, its planned offer
		//    first. One whose plan fell through (the agent took a selection meanwhile) takes the next
		//    of its offers no other task of the round was planned for
		const autoTasks = ready.filter(
			({ taskId, request }) =>
				collectedByTask.has(taskId) && request.selectionMode !== "choose",
		);
		const plan = await this.planRound(autoTasks, collectedByTask);
		await Promise.all(
			autoTasks.map(({ taskId }) =>
				this.enqueue(taskId, async () => {
					const task = await this.ended(taskId);
					if (task === undefined) {
						return;
					}
					// The task's current offer of each planned agent, as an offer may have changed
					const candidates = (plan.get(taskId) ?? []).flatMap(
						({ agent }) =>
							task.offers.find(
								(stored) =>
									stored.agent === agent && stored.offer.decision === "accept",
							) ?? [],
					);
					await this.assign(task, candidates);
				}),
			),
		);

		// 3. Choose mode: options from the agents still free, ranked again from the task's current
		//    offers, so each option shows the terms a selection of it assigns
		await Promise.all(
			ready
				.filter(
					({ taskId, request }) =>
						collectedByTask.has(taskId) && request.selectionMode === "choose",
				)
				.map(({ taskId }) =>
					this.enqueue(taskId, async () => {
						const task = await this.ended(taskId);
						const collected =
							task === undefined ? undefined : await this.rankCollection(task);
						if (task === undefined || collected === undefined) {
							return;
						}
						await this.offerOptions(task, collected);
					}),
				),
		);
	}

	// A task's stored record if it still collects and its collection has still ended, for a step
	// of the round in the task's queue
	private async ended(taskId: TaskId): Promise<TaskRecord | undefined> {
		const task = await this.dependencies.stores.tasks.get(taskId);
		return task !== undefined &&
			(await this.collectionEnded(task, this.dependencies.clock.now()))
			? task
			: undefined;
	}

	// A collecting task's collection has ended: respondBy passed, or every eligible agent answered;
	// while precise offers are asked for, the refinement's respondBy passed or every agent asked
	// answered. A task whose quick offers ended without a refinement decision counts as ended: the
	// round asks for the precise offers then (refineIfNeeded)
	private async collectionEnded(task: TaskRecord, now: Date): Promise<boolean> {
		if (task.state.phase !== "collecting") {
			return false;
		}
		const deadline = collectionDeadline(task);
		if (deadline === undefined || now >= new Date(deadline)) {
			return true;
		}
		return this.answersComplete(task);
	}

	// The round's plan for the auto-mode tasks: per task, the offers to try in order. Its planned
	// offer first, then its other offers in its own ranked order (those that count, then its
	// fallback offers), skipping those whose agent the round planned for another task. Only offers
	// of agents still free and still eligible take part. Tasks of one task type are matched
	// together, with the task type's default criteria; a fallback offer is planned only where it
	// lets the round serve one more task. A matching that fails is reported, and those tasks take
	// their offers in ranked order instead
	private async planRound(
		tasks: TaskRecord[],
		collectedByTask: Map<TaskId, RankedCollection>,
	): Promise<Map<TaskId, StoredOffer[]>> {
		const { matching } = this.dependencies;

		// 1. Each task's offers that can still win, in its ranked order
		const usable = new Map<TaskId, StoredOffer[]>();
		for (const task of tasks) {
			const collected = collectedByTask.get(task.taskId) as RankedCollection;
			const offers: StoredOffer[] = [];
			for (const stored of rankedOffers(collected)) {
				if (
					!this.isOccupied(stored.agent, task.taskId) &&
					(await this.isEligibleForTask(task, stored.agent))
				) {
					offers.push(stored);
				}
			}
			usable.set(task.taskId, offers);
		}

		// 2. One matching per task type
		const plannedAgent = new Map<TaskId, Did>();
		const byTaskType = new Map<Nsid, TaskRecord[]>();
		for (const task of tasks) {
			const { taskType } = (
				collectedByTask.get(task.taskId) as RankedCollection
			).module;
			byTaskType.set(taskType, [...(byTaskType.get(taskType) ?? []), task]);
		}
		for (const sameType of byTaskType.values()) {
			const { module } = collectedByTask.get(
				sameType[0].taskId,
			) as RankedCollection;
			const roundTasks: RoundTask[] = sameType.map(({ taskId }) => {
				const collected = collectedByTask.get(taskId) as RankedCollection;
				const optionOf = new Map(
					[...collected.offerByOption].map(([optionId, stored]) => [
						stored,
						optionId,
					]),
				);
				const fallbacks = new Set(
					collected.fallback.map(({ optionId }) => optionId),
				);
				return {
					taskId,
					candidates: (usable.get(taskId) ?? []).map((stored) => {
						const optionId = optionOf.get(stored) as string;
						return {
							optionId,
							agent: stored.agent,
							values: module.featureValues(
								collected.parsedOfferByOption.get(optionId),
							),
							...(fallbacks.has(optionId) ? { fallback: true } : {}),
						};
					}),
				};
			});
			try {
				const assignments = await matching.assignRound(
					[...module.defaultCriteria],
					roundTasks,
				);
				for (const { taskId, optionId } of assignments) {
					const stored = collectedByTask
						.get(taskId)
						?.offerByOption.get(optionId);
					if (stored !== undefined) {
						plannedAgent.set(taskId, stored.agent);
					}
				}
			} catch (error) {
				this.onError(error);
			}
		}

		// 3. The order each task tries its offers in
		const plannedAgents = new Set(plannedAgent.values());
		const plan = new Map<TaskId, StoredOffer[]>();
		for (const { taskId } of tasks) {
			const offers = usable.get(taskId) ?? [];
			const own = plannedAgent.get(taskId);
			plan.set(taskId, [
				...offers.filter(({ agent }) => agent === own),
				...offers.filter(
					({ agent }) => agent !== own && !plannedAgents.has(agent),
				),
			]);
		}
		return plan;
	}

	// * * * * * * * * * * * * * * * * * *
	// Assignment and end phases
	// * * * * * * * * * * * * * * * * * *

	// Assign the first candidate whose agent is still eligible and free; with none the task ends in
	// noOffers. The occupancy check and the reservation run without an await in between, so two
	// tasks that close at the same moment cannot both take one agent (ADR-008)
	private async assign(
		task: TaskRecord,
		candidates: StoredOffer[],
	): Promise<void> {
		const { signer, clock, stores } = this.dependencies;

		// 1. An agent that lost its access to every feed of the task since it offered (its operator
		//    suspended, the agent suspended, a private feed's allowlist changed) cannot win. Checked
		//    before the reservation, since eligibility reads the stores
		const eligibleCandidates: StoredOffer[] = [];
		for (const candidate of candidates) {
			if (await this.isEligibleForTask(task, candidate.agent)) {
				eligibleCandidates.push(candidate);
			}
		}

		// 2. The first eligible candidate that is still free is reserved, with no await in between.
		//    None: more agents are asked, or the task ends in noOffers. Not after a selection: the
		//    requester picked from these options, and the search ended with them
		const winner = eligibleCandidates.find(({ agent }) =>
			this.reserveAgent(agent, task.taskId),
		);
		if (winner === undefined) {
			if (task.state.phase === "collecting") {
				await this.widenOrFinish(task);
			} else {
				await this.finish(task, "noOffers");
			}
			return;
		}
		const now = clock.now();

		// 3. The signed assignment carries the exact request and the winner's terms
		const unsigned: Omit<Assignment, "attestation"> = {
			$type: "com.hivemind-network.coordinator.assignment",
			taskId: task.taskId,
			agent: winner.agent,
			requester: task.requester,
			request: task.request.payload,
			terms: offerPayload(winner),
			issuedAt: l.toDatetimeString(now),
		};
		// Nothing is stored yet, so a failed signature frees the agent right away
		let attestation: Assignment["attestation"];
		try {
			attestation = await signer.sign(unsigned);
		} catch (error) {
			this.freeAgent(winner.agent, task.taskId);
			throw error;
		}
		const assignment: Assignment = { ...unsigned, attestation };

		// 4. Store and publish: billed once, the winner joins the task space with the assignment.
		//    The task space watch then waits for its progress
		task.assignment = assignment;
		task.state = { ...taskState("assigned", now), assignedAgent: winner.agent };
		try {
			await this.commit(task);
		} catch (error) {
			// Free the agent again only if the assignment is known not to be stored. If that cannot
			// be read either, it stays reserved until the next start rebuilds the reservations
			let stored: TaskRecord | undefined;
			try {
				stored = await stores.tasks.get(task.taskId);
			} catch {
				throw error;
			}
			if (stored?.state.assignedAgent !== winner.agent) {
				this.freeAgent(winner.agent, task.taskId);
			}
			throw error;
		}
	}

	// An agent is occupied while another task it is assigned to has not ended
	private isOccupied(agent: Did, taskId: TaskId): boolean {
		const activeTask = this.activeTaskOfAgent.get(agent);
		return activeTask !== undefined && activeTask !== taskId;
	}

	private reserveAgent(agent: Did, taskId: TaskId): boolean {
		if (this.isOccupied(agent, taskId)) {
			return false;
		}
		this.activeTaskOfAgent.set(agent, taskId);
		return true;
	}

	private freeAgent(agent: Did | undefined, taskId: TaskId): void {
		if (agent !== undefined && this.activeTaskOfAgent.get(agent) === taskId) {
			this.activeTaskOfAgent.delete(agent);
		}
	}

	// An assigned agent stays named in the end phase; a failure says why (taskState.failureReason),
	// so readers know whether an agent report is still on its way
	private async finish(
		task: TaskRecord,
		phase: TaskPhase,
		failureReason?: FailureReason,
	): Promise<void> {
		const { assignedAgent } = task.state;
		task.state = withSearch(
			{
				...taskState(phase, this.dependencies.clock.now()),
				...(assignedAgent === undefined ? {} : { assignedAgent }),
				...(failureReason === undefined ? {} : { failureReason }),
			},
			task,
		);
		await this.commit(task);
	}

	// * * * * * * * * * * * * * * * * * *
	// Pre-filtered dispatch (ADR-017)
	// * * * * * * * * * * * * * * * * * *

	// Start the batch `from`: it names the agents asked before, who stay asked and whose answers
	// count, and the free agents not asked yet, as many in all as batchSize allows; only those it
	// adds count against the budget. The answer window starts again. With assignment rounds a batch
	// that finds no agent to add runs all the same, until the next round, so the search widens
	// only after a round that could not assign the task; its call for offers is not written again
	// (publish). Without rounds such a batch is skipped, as nothing but its answer window would end
	// it. False if no batch up to the last runs
	private async startBatch(
		task: TaskRecord,
		from: number,
		now: Date,
	): Promise<boolean> {
		const module = this.moduleOf(task);
		const asked = task.search?.candidates ?? [];
		const askedBefore = new Set(asked);
		const free = (await this.rankFreeAgents(task)).filter(
			(agent) => !askedBefore.has(agent),
		);
		const { taskType } = module;
		const budget =
			this.config.candidateBudgetsPerMinute?.[taskType] ??
			this.config.candidateBudgetPerMinute;
		const batches = this.config.searchBatches;
		for (let batch = from; batch <= batches; batch++) {
			const size = Math.min(
				MAX_CANDIDATES,
				batchSize(
					taskType,
					batch,
					asked.length,
					this.candidateMonitor.budgetLeft(taskType, budget),
					this.config,
				),
			);
			const added = free.slice(0, Math.max(0, size - asked.length));
			if (added.length === 0 && !this.roundsRun()) {
				continue;
			}
			if (added.length > 0) {
				this.candidateMonitor.record(taskType, added.length, now);
			}
			task.search = { batch, batches, candidates: [...asked, ...added] };
			task.refinement = undefined;
			// A batch that names no one new waits for no one new: the next round ends it, even if
			// an agent asked before has not answered (it had its answer window)
			const deadline =
				added.length === 0
					? nextRoundAt(now, this.config.assignmentIntervalMs)
					: respondBy(
							now,
							await this.answerWindowsOf(task),
							task.request.maxWaitMs,
							this.config,
						);
			task.state = withSearch(
				{
					...taskState("collecting", now),
					respondBy: l.toDatetimeString(deadline),
				},
				task,
			);
			return true;
		}
		return false;
	}

	// None of the agents asked so far took the task: the next batch asks more of them; with none
	// left to run, the task ends in noOffers with its search marked as done (the last batch), so
	// the requester knows even the widest found no agent
	private async widenOrFinish(task: TaskRecord): Promise<void> {
		const { search } = task;
		if (search === undefined) {
			await this.finish(task, "noOffers");
			return;
		}
		const now = this.dependencies.clock.now();
		if (
			search.batch < search.batches &&
			(await this.startBatch(task, search.batch + 1, now))
		) {
			await this.commit(task);
			return;
		}
		task.search = { ...search, batch: search.batches };
		await this.finish(task, "noOffers");
	}

	// The agents that may serve the task and are not assigned elsewhere, best first by their
	// reported status (rankCandidates); busy ones and those that do not fit are left out
	private async rankFreeAgents(task: TaskRecord): Promise<Did[]> {
		const module = this.moduleOf(task);
		const request = this.requestOf(task);
		const agents = [...(await this.eligibleAgents(task))]
			.filter((agent) => !this.isOccupied(agent, task.taskId))
			.map((agent) => {
				const status = this.statuses.current(agent);
				return status === undefined ? { agent } : { agent, status };
			});
		return rankCandidates(agents, (status) =>
			module.candidateScore(request, status),
		);
	}

	// The answer windows the matched feeds declare, scaled with the network timings
	private async answerWindowsOf(task: TaskRecord): Promise<number[]> {
		const windows: number[] = [];
		for (const uri of task.matchedFeeds) {
			const feed = await this.dependencies.stores.publicIndex.getFeed(uri);
			if (feed !== undefined) {
				windows.push(
					Math.round(
						(feed.declaration.answerWindowMs * this.timingPercent) / 100,
					),
				);
			}
		}
		return windows;
	}

	// Publishing the end phase also closes the dispatches of a task still collecting
	private async cancel(taskId: TaskId): Promise<void> {
		const task = await this.dependencies.stores.tasks.get(taskId);
		if (task === undefined || !canChangePhase(task.state.phase, "cancelled")) {
			return;
		}
		await this.finish(task, "cancelled");
	}

	// The assigned agent reported nothing within the start window: it crashed, is offline or
	// refused the assignment. The task fails and the agent is free again (ADR-010)
	private async failUnstarted(taskId: TaskId): Promise<void> {
		const task = await this.dependencies.stores.tasks.get(taskId);
		if (task?.state.phase === "assigned" && task.agentStartedAt === undefined) {
			await this.finish(task, "failed", "agentDidNotStart");
		}
	}

	// The assigned agent had started, then said it is available again, and reported neither
	// progress nor busy within the abandon window: it no longer carries the task out (it was
	// restarted and knows nothing of it, say). The task fails and the agent is free again
	// (ADR-024). Checked again here: the agent may have gone on meanwhile
	private async failAbandoned(taskId: TaskId): Promise<void> {
		const task = await this.dependencies.stores.tasks.get(taskId);
		const agent = task?.state.assignedAgent;
		if (
			task?.state.phase === "assigned" &&
			task.agentStartedAt !== undefined &&
			agent !== undefined &&
			this.running.get(taskId)?.availableSince !== undefined &&
			this.statuses.isAvailable(agent)
		) {
			await this.finish(task, "failed", "agentAbandoned");
		}
	}

	// A status arrived from an agent that holds a task. While it carries the task out an agent
	// reports busy (the SDK does, whatever its behavior says), so one that had started and now
	// says it is available has dropped the task, or its status is on its way past its progress:
	// the abandon window tells which. Busy again: the window is off
	private noteStatusOfAssigned(agent: Did): void {
		const taskId = this.activeTaskOfAgent.get(agent);
		if (taskId === undefined) {
			return;
		}
		this.enqueue(taskId, async () => {
			const task = await this.dependencies.stores.tasks.get(taskId);
			if (
				task?.state.phase !== "assigned" ||
				task.state.assignedAgent !== agent ||
				task.agentStartedAt === undefined
			) {
				return;
			}
			const runningTask = this.runningTask(taskId);
			const available = this.statuses.isAvailable(agent);
			if (available === (runningTask.availableSince !== undefined)) {
				return;
			}
			runningTask.availableSince = available
				? this.dependencies.clock.now().getTime()
				: undefined;
			this.armTimer(task);
		}).catch(this.onError);
	}

	private async expire(taskId: TaskId): Promise<void> {
		const task = await this.dependencies.stores.tasks.get(taskId);
		if (task?.state.phase === "awaitingSelection") {
			await this.finish(task, "expired");
		}
	}

	// * * * * * * * * * * * * * * * * * *
	// Task space
	// * * * * * * * * * * * * * * * * * *

	private async onTaskSpaceChange(
		taskId: TaskId,
		change: RecordChange,
	): Promise<void> {
		const { stores, clock } = this.dependencies;
		const { author, collection, record } = change;
		if (change.action === "delete" || record === undefined) {
			return;
		}
		const task = await stores.tasks.get(taskId);
		if (task === undefined || isEndPhase(task.state.phase)) {
			return;
		}

		// The requester's selection, in choose mode and before selectBy
		if (
			collection === SELECTION_COLLECTION &&
			author === task.requester &&
			task.state.phase === "awaitingSelection"
		) {
			const parsed = hivemind.requester.selection.main.safeParse(record);
			const deadlinePassed =
				task.state.selectBy !== undefined &&
				clock.now() > new Date(task.state.selectBy);
			if (!parsed.success || deadlinePassed) {
				return;
			}
			const options = task.state.options ?? [];
			const chosen = options.find(
				({ optionId }) => optionId === parsed.value.optionId,
			);
			if (chosen === undefined) {
				return;
			}
			// If the chosen agent took another task meanwhile, the next free option in ranked
			// order is assigned instead
			const ordered = [
				chosen,
				...options.filter((option) => option !== chosen),
			];
			await this.assign(
				task,
				ordered.flatMap(
					(option) =>
						task.offers.find(({ agent }) => agent === option.agent) ?? [],
				),
			);
			return;
		}

		// The assigned agent's result
		if (
			collection === PROGRESS_COLLECTION &&
			author === task.assignment?.agent &&
			task.state.phase === "assigned"
		) {
			const parsed = hivemind.agent.progress.main.safeParse(record);
			if (!parsed.success) {
				return;
			}
			// The first progress shows the agent took the task: its start deadline no longer applies,
			// even if storing the mark fails. Stored without publishing, since the state the spaces
			// show does not change; a failed store is reported, and the next write of the task (its
			// next progress or its end) stores the mark with it
			if (task.agentStartedAt === undefined) {
				task.agentStartedAt = l.toDatetimeString(this.dependencies.clock.now());
				this.cancelTimer(task.taskId);
				try {
					await this.dependencies.stores.tasks.put(task);
				} catch (error) {
					this.onError(error);
				}
			}
			// Progress after the agent said it is available: it carries the task out after all
			const runningTask = this.running.get(task.taskId);
			if (runningTask?.availableSince !== undefined) {
				runningTask.availableSince = undefined;
				this.cancelTimer(task.taskId);
			}
			const { status } = parsed.value;
			if (status === "completed") {
				await this.finish(task, "completed");
			}
			if (status === "failed") {
				await this.finish(task, "failed", "agentReported");
			}
		}
		// Everything else in the task space is the coordinator's own or written by the wrong role
	}

	// * * * * * * * * * * * * * * * * * *
	// Resuming after a restart
	// * * * * * * * * * * * * * * * * * *

	// After a restart. A running task is published again in full (the writes are idempotent), so the
	// spaces show it even if they lost a write; its deadline is re-armed and fires right away if it
	// passed while the coordinator was down. An ended task gets only the writes it still owes
	private async resume(taskId: TaskId): Promise<void> {
		const task = await this.dependencies.stores.tasks.get(taskId);
		if (task === undefined) {
			return;
		}
		if (isEndPhase(task.state.phase)) {
			await this.sync(taskId);
			return;
		}
		task.written = undefined;
		await this.commit(task);
	}

	// * * * * * * * * * * * * * * * * * *
	// Publishing
	// * * * * * * * * * * * * * * * * * *

	// Every state change: stored as not yet published, the deadline re-armed (an end phase releases
	// timer and watch instead), then published. The deadline does not wait for the spaces
	private async commit(task: TaskRecord): Promise<void> {
		task.published = false;
		await this.dependencies.stores.tasks.put(task);
		this.noteRefinementDecision(task);
		if (isEndPhase(task.state.phase)) {
			this.release(task.taskId);
			this.freeAgent(task.state.assignedAgent, task.taskId);
		} else {
			this.armTimer(task);
		}
		await this.sync(task.taskId);
	}

	// Publishes the stored task if that is still owed, and follows the task space while the task
	// runs. A failure is reported and tried again later; the task also stays listed for start()
	private async sync(taskId: TaskId): Promise<void> {
		const { stores } = this.dependencies;
		const task = await stores.tasks.get(taskId);
		if (task === undefined || this.stopped) {
			return;
		}
		try {
			if (task.published === false) {
				await this.publish(task);
				task.published = true;
				await stores.tasks.put(task);
			}
			if (!isEndPhase(task.state.phase)) {
				await this.watch(task);
			}
			this.clearRetry(taskId);
		} catch (error) {
			this.onError(error);
			this.scheduleRetry(taskId);
		}
	}

	// What the spaces and billing must show for the stored task. Every write is idempotent, so a
	// publish that failed halfway is simply repeated; writes an earlier state made (task.written)
	// are not made again
	private async publish(task: TaskRecord): Promise<void> {
		const { spaces, billing } = this.dependencies;
		const { taskId, state, assignment } = task;
		task.written ??= {};
		const { written } = task;

		// 1. The task space, with the requester as member
		if (!written.taskSpace) {
			await spaces.createTaskSpace(taskId, task.requester);
			written.taskSpace = true;
		}

		// 2. An assignment: billed once per task, in the month it was issued; the winner joins the
		//    task space while the task is assigned
		if (assignment !== undefined) {
			await billing.recordAssignment(
				taskId,
				assignment.agent,
				new Date(assignment.issuedAt),
			);
			if (state.phase === "assigned" && !written.assignment) {
				await spaces.assign(taskId, assignment);
				written.assignment = true;
			}
		}

		// 3. The calls for offers: open while collecting and while the requester selects. Once the
		//    task is assigned they close by naming the winner, who joined the task space before
		//    (ADR-018): the agents that answered learn from the feed whether they won, and only the
		//    winner opens the task space. They are deleted once the task ends, and at once when it
		//    ends without an assignment. While collecting, a call is written again only when it
		//    asks someone new (a batch that adds agents, a refinement): every agent of a feed reads
		//    each change of it. One that names no agent is not written at all
		if (state.phase === "collecting") {
			const call = callFor(task);
			if (call !== undefined && written.call !== call) {
				await this.writeDispatches(task);
				written.call = call;
			}
		} else if (
			state.phase === "assigned" &&
			assignment !== undefined &&
			written.dispatches === undefined
		) {
			await this.writeDispatches(task, assignment.agent);
			written.dispatches = "awarded";
		} else if (isEndPhase(state.phase) && written.dispatches !== "deleted") {
			for (const feed of task.matchedFeeds) {
				await spaces.closeDispatch(feed, taskId);
			}
			written.dispatches = "deleted";
		}

		// 4. The state last: once the requester sees it, everything it implies is in place
		await spaces.writeTaskState(taskId, state);
	}

	private scheduleRetry(taskId: TaskId): void {
		if (this.stopped) {
			return;
		}
		const { clock } = this.dependencies;
		const retry = this.retries.get(taskId) ?? { failedAttempts: 0 };
		retry.cancel?.();
		retry.failedAttempts += 1;
		const delayMs = retryDelayMs(retry.failedAttempts, this.config);
		retry.cancel = clock.setTimer(
			new Date(clock.now().getTime() + delayMs),
			() => {
				retry.cancel = undefined;
				this.enqueue(taskId, () => this.sync(taskId)).catch(this.onError);
			},
		);
		this.retries.set(taskId, retry);
	}

	private clearRetry(taskId: TaskId): void {
		this.retries.get(taskId)?.cancel?.();
		this.retries.delete(taskId);
	}

	// * * * * * * * * * * * * * * * * * *
	// Helpers
	// * * * * * * * * * * * * * * * * * *

	// The task's call for offers into each matched feed; with the agent it was assigned to, closed
	// (ADR-018)
	private async writeDispatches(
		task: TaskRecord,
		assignedAgent?: Did,
	): Promise<void> {
		const { spaces, clock } = this.dependencies;
		const module = this.moduleOf(task);
		const { refinement } = task;
		const dispatch = {
			$type: "com.hivemind-network.coordinator.dispatch" as const,
			taskId: task.taskId,
			payload: l.asUnknown$TypedObject(
				module.coarsen(this.requestOf(task)) as TypedObject,
			),
			respondBy: task.state.respondBy ?? l.toDatetimeString(clock.now()),
			// Pre-filtered dispatch: who may answer (ADR-017)
			...(task.search === undefined
				? {}
				: { candidates: task.search.candidates }),
			// Two-step offers: who is asked for a precise offer, and until when (ADR-013)
			...(refinement !== undefined && refinement.agents.length > 0
				? {
						refine: {
							agents: refinement.agents,
							respondBy: refinement.respondBy,
						},
					}
				: {}),
			...(assignedAgent === undefined ? {} : { assignedAgent }),
			createdAt: task.state.updatedAt,
		};
		for (const feed of task.matchedFeeds) {
			await spaces.writeDispatch(feed, dispatch);
		}
	}

	// Follows the task space, once per run. The runner may stop, or the task end, while the watch
	// is being set up; the new watch is then closed right away
	private async watch(task: TaskRecord): Promise<void> {
		const runningTask = this.runningTask(task.taskId);
		if (runningTask.stopWatching !== undefined) {
			return;
		}
		const stopWatching = await this.dependencies.spaces.watchTaskSpace(
			task.taskId,
			(change) => {
				this.enqueue(task.taskId, () =>
					this.onTaskSpaceChange(task.taskId, change),
				).catch(this.onError);
			},
		);
		if (this.stopped || this.running.get(task.taskId) !== runningTask) {
			stopWatching();
			return;
		}
		runningTask.stopWatching = stopWatching;
		// The progress of the first sync is queued for this task now: an unstarted agent's start
		// window can count from here
		runningTask.followedAt = this.dependencies.clock.now().getTime();
		// Also the window of an agent that said meanwhile it is available again (ADR-024)
		if (task.state.phase === "assigned") {
			this.armTimer(task);
		}
	}

	// Arms the current phase's deadline; nothing once the runner has stopped
	private armTimer(task: TaskRecord): void {
		if (this.stopped) {
			return;
		}
		const { phase, selectBy: selectionDeadline } = task.state;
		this.cancelTimer(task.taskId);
		const { taskId } = task;
		// Collecting: the quick offers' respondBy, then (asked for precise offers, ADR-013) the
		// refinement's. Without rounds the deadline ends collection; with rounds the round does
		// (runRound), and the quick offers' deadline only starts the refinement. The deadline ends
		// collection only if it still does when its turn in the queue comes: an answer queued ahead
		// of it may have started the refinement meanwhile
		const deadline =
			phase === "collecting" ? collectionDeadline(task) : undefined;
		if (deadline !== undefined) {
			const change = !this.roundsRun()
				? () => this.endCollection(taskId, deadline)
				: isRefining(task)
					? undefined
					: () => this.startRefinement(taskId);
			if (change !== undefined) {
				this.runningTask(taskId).cancelTimer = this.dependencies.clock.setTimer(
					new Date(deadline),
					() => this.runDeadline(taskId, change),
				);
			}
		}
		if (phase === "awaitingSelection" && selectionDeadline !== undefined) {
			this.runningTask(taskId).cancelTimer = this.dependencies.clock.setTimer(
				new Date(selectionDeadline),
				() => this.runDeadline(taskId, () => this.expire(taskId)),
			);
		}
		// The assigned agent's first progress, counted from the assignment, or after a restart from
		// when this process follows the task space again: its progress written meanwhile is then
		// queued ahead of the deadline. No deadline before the space is followed
		const followedAt = this.running.get(taskId)?.followedAt;
		if (
			phase === "assigned" &&
			task.agentStartedAt === undefined &&
			followedAt !== undefined
		) {
			const startDeadline =
				Math.max(Date.parse(task.state.updatedAt), followedAt) +
				this.config.startWindowMs;
			this.runningTask(taskId).cancelTimer = this.dependencies.clock.setTimer(
				new Date(startDeadline),
				() => this.runDeadline(taskId, () => this.failUnstarted(taskId)),
			);
		}
		// An agent that had started and now says it is available again (ADR-024): its window to
		// report progress or busy, counted like the start window. Its progress written while this
		// process did not follow the task space is queued ahead of the deadline
		const availableSince = this.running.get(taskId)?.availableSince;
		if (
			phase === "assigned" &&
			task.agentStartedAt !== undefined &&
			availableSince !== undefined &&
			followedAt !== undefined
		) {
			const abandonDeadline =
				Math.max(availableSince, followedAt) + this.config.abandonWindowMs;
			this.runningTask(taskId).cancelTimer = this.dependencies.clock.setTimer(
				new Date(abandonDeadline),
				() => this.runDeadline(taskId, () => this.failAbandoned(taskId)),
			);
		}
	}

	// A deadline's change of phase. Its timer fires once, so a failure (the database, say) is
	// reported and the change tried again with the delays of failed writes. Each change checks the
	// phase first, so once the task moved on, a retry finds nothing to do; a new deadline cancels it
	private runDeadline(
		taskId: TaskId,
		change: () => Promise<void>,
		failedAttempts = 0,
	): void {
		this.enqueue(taskId, async () => {
			try {
				await change();
			} catch (error) {
				this.onError(error);
				if (this.stopped || !this.running.has(taskId)) {
					return;
				}
				const { clock } = this.dependencies;
				const attempts = failedAttempts + 1;
				this.runningTask(taskId).cancelTimer = clock.setTimer(
					new Date(clock.now().getTime() + retryDelayMs(attempts, this.config)),
					() => this.runDeadline(taskId, change, attempts),
				);
			}
		}).catch(this.onError);
	}

	private cancelTimer(taskId: TaskId): void {
		const runningTask = this.running.get(taskId);
		runningTask?.cancelTimer?.();
		if (runningTask !== undefined) {
			runningTask.cancelTimer = undefined;
		}
	}

	// The task is over (or the runner stops): no timer, no watch
	private release(taskId: TaskId): void {
		const runningTask = this.running.get(taskId);
		runningTask?.cancelTimer?.();
		runningTask?.stopWatching?.();
		this.running.delete(taskId);
	}

	private runningTask(taskId: TaskId): RunningTask {
		const existing = this.running.get(taskId);
		if (existing !== undefined) {
			return existing;
		}
		const created: RunningTask = {};
		this.running.set(taskId, created);
		return created;
	}

	// Steps of one task run in order; a failing step is reported and does not block the next
	private enqueue(key: string, step: () => Promise<void>): Promise<void> {
		const previous = this.queues.get(key) ?? Promise.resolve();
		const next = previous.then(step).catch(this.onError);
		this.queues.set(key, next);
		next.finally(() => {
			if (this.queues.get(key) === next) {
				this.queues.delete(key);
			}
		});
		return next;
	}

	private async isEligibleForTask(
		task: TaskRecord,
		agent: Did,
	): Promise<boolean> {
		const { stores } = this.dependencies;
		for (const feedUri of task.matchedFeeds) {
			const feed = await stores.publicIndex.getFeed(feedUri);
			if (feed !== undefined && (await agentMayReadFeed(stores, agent, feed))) {
				return true;
			}
		}
		return false;
	}

	// Agents that list one of the task's feeds and may read it
	private async eligibleAgents(task: TaskRecord): Promise<Set<Did>> {
		const { stores } = this.dependencies;
		const eligible = new Set<Did>();
		for (const feedUri of task.matchedFeeds) {
			const feed = await stores.publicIndex.getFeed(feedUri);
			if (feed === undefined) {
				continue;
			}
			for (const agent of await stores.publicIndex.listAgentsServing(feedUri)) {
				if (await agentMayReadFeed(stores, agent, feed)) {
					eligible.add(agent);
				}
			}
		}
		return eligible;
	}

	private offerFits(task: TaskRecord, offer: AgentOffer): boolean {
		if (offer.payload === undefined) {
			return false;
		}
		try {
			this.moduleOf(task).parseOffer(
				l.asUnknown$TypedObject(offer.payload),
				this.requestOf(task),
			);
			return true;
		} catch {
			return false;
		}
	}

	// A stored task always has a supported task type, or it ended in noCoverage
	private moduleOf(task: TaskRecord): AnyTaskTypeModule {
		const module = this.modules.get(taskTypeOf(task.request.payload));
		if (module === undefined) {
			throw new Error(`Task ${task.taskId}: task type no longer supported`);
		}
		return module;
	}

	private requestOf(task: TaskRecord): unknown {
		return this.moduleOf(task).parseRequest(task.request.payload);
	}
}

// Two-step offers (ADR-013): precise offers are asked for and the task waits for them
function isRefining(task: TaskRecord): boolean {
	return (task.refinement?.agents.length ?? 0) > 0;
}

// The deadline that ends collection now: respondBy, or while precise offers are asked for the
// refinement's respondBy
function collectionDeadline(task: TaskRecord): string | undefined {
	return isRefining(task) ? task.refinement?.respondBy : task.state.respondBy;
}

// What a collecting task's call for offers asks, as a key that changes when it asks someone new:
// the agents it names (ADR-017) and those asked for a precise offer, until when (ADR-013). A
// task stored before ADR-017 names none and asks every eligible agent. Undefined: it asks no one
function callFor(task: TaskRecord): string | undefined {
	const { search, refinement } = task;
	if (
		search !== undefined &&
		search.candidates.length === 0 &&
		(refinement === undefined || refinement.agents.length === 0)
	) {
		return undefined;
	}
	return JSON.stringify([
		search?.candidates ?? "every eligible agent",
		refinement?.agents ?? [],
		refinement?.respondBy ?? "",
	]);
}

// Whether an agent's answer still counts: only from the candidates the dispatches name (ADR-017),
// before respondBy; once precise offers are asked for, only the agents asked may answer, before
// the refinement's respondBy, even if the quick offers ended early (ADR-013). Answers that came
// before stay
function mayAnswer(task: TaskRecord, agent: Did, now: Date): boolean {
	if (task.search !== undefined && !task.search.candidates.includes(agent)) {
		return false;
	}
	if (isRefining(task) && task.refinement?.agents.includes(agent) !== true) {
		return false;
	}
	const deadline = collectionDeadline(task);
	return deadline === undefined || now < new Date(deadline);
}

// The accepted offers that count: all of them, or once precise offers were asked for, those of
// the agents asked and the precise ones of the others; quick offers of agents not asked drop out
function countingOffers(task: TaskRecord): StoredOffer[] {
	const asked = task.refinement?.agents ?? [];
	return task.offers.filter(
		({ agent, offer }) =>
			offer.decision === "accept" &&
			(asked.length === 0 ||
				asked.includes(agent) ||
				offer.precision !== "quick"),
	);
}

// The quick offers that dropped out (ADR-013): the fallback where none of the offers that count
// can serve the task, because their agents are taken or went to other tasks of the round
function fallbackOffers(task: TaskRecord): StoredOffer[] {
	const asked = task.refinement?.agents ?? [];
	return task.offers.filter(
		({ agent, offer }) =>
			offer.decision === "accept" &&
			asked.length > 0 &&
			!asked.includes(agent) &&
			offer.precision === "quick",
	);
}

// Every agent asked for a precise offer answered: with a precise offer, or a decline
function preciseAnswersComplete(task: TaskRecord): boolean {
	return (task.refinement?.agents ?? []).every((agent) => {
		const answer = task.offers.find((stored) => stored.agent === agent)?.offer;
		return (
			answer !== undefined &&
			(answer.decision === "decline" || answer.precision !== "quick")
		);
	});
}

// The accepted offers of a ranked collection, best first: those that count, then the fallback
// offers
function rankedOffers(collected: RankedCollection): StoredOffer[] {
	return [...collected.ranked, ...collected.fallback].flatMap(
		({ optionId }) => collected.offerByOption.get(optionId) ?? [],
	);
}

// A task state without options or deadlines; callers add what the phase needs
// Why the coordinator ended a task as failed (taskState.failureReason)
type FailureReason =
	| "agentReported"
	| "agentDidNotStart"
	| "agentAbandoned"
	| "offersNotRankable";

function taskState(phase: TaskPhase, at: Date): TaskState {
	return {
		$type: "com.hivemind-network.coordinator.taskState",
		phase,
		updatedAt: l.toDatetimeString(at),
	};
}

// The state with the task's search, as the requester sees it (taskState#search), if it has one
function withSearch(state: TaskState, task: TaskRecord): TaskState {
	const { search } = task;
	return search === undefined
		? state
		: {
				...state,
				search: {
					batch: search.batch,
					batches: search.batches,
					candidates: search.candidates.length,
				},
			};
}

// The payload of an accepted offer; receiveOffer stores accepts only with one
function offerPayload({ agent, offer }: StoredOffer): TypedObject {
	if (offer.payload === undefined) {
		throw new Error(`Accepted offer by ${agent} has no payload`);
	}
	return l.asUnknown$TypedObject(offer.payload);
}

// Queue key of an intake record: its changes are handled in the order they arrive
function recordKey({ author, collection, rkey }: RecordChange): string {
	return `${author} ${collection} ${rkey}`;
}
