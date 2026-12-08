import { setTimeout as sleep } from "node:timers/promises";
import { TID } from "@atproto/common-web";
import { IdResolver, MemoryCache } from "@atproto/identity";
import { l } from "@atproto/lex";
import * as hivemind from "../core/protocol/generated/com/hivemind-network.js";
import {
	type AtprotoGateway,
	type RecordChange,
	SpaceAccessDeniedError,
} from "../core/protocol/interfaces/internal/atproto_gateway.js";
import type { AttestationVerifier } from "../core/protocol/interfaces/internal/attestation.js";
import type {
	AgentBehavior,
	AgentClient,
	AgentClientOptions,
} from "../core/protocol/interfaces/internal/client_lib.js";
import { isEndPhase } from "../core/protocol/interfaces/internal/task_phases.js";
import type {
	AgentOffer,
	AgentProgress,
	Assignment,
	AtUri,
	Did,
	Dispatch,
	Draft,
	SpaceRef,
	TaskId,
	TypedObject,
} from "../core/protocol/interfaces/internal/types.js";
import {
	feedSpaceRef,
	offerIntakeSpaceRef,
	taskSpaceRef,
} from "../core/protocol/protocol_config/space_definition.js";
import {
	moduleForPayload,
	taskTypeOf,
} from "../core/protocol/type_definition/task_types/task_index.js";
import { AgentStatusReporter } from "./agent_status.js";
import {
	type AssignmentConfig,
	DEFAULT_ASSIGNMENT_CONFIG,
} from "./assignment_config.js";
import { DidAttestationVerifier } from "./attestation_verifier.js";
import {
	DEFAULT_OFFER_ROUTING_CONFIG,
	type OfferRoutingConfig,
} from "./offer_routing_config.js";

// The offer portion of AgentClient (K4): follow feed spaces, ask the operator's behavior once
// per task, and write its answer into the coordinator's offer intake. The assignment portion (K5),
// AgentAssignmentRunner below, takes over once a task's collection ends. HivemindAgent, at the
// end, runs both with the agent's profile (K1). Only AtprotoGateway is used, so either
// implementation fits.

// Record key of the agent's profile: one profile per agent (agent/profile.json, key literal:self)
const PROFILE_RKEY = "self";

export interface AgentOfferRouterDependencies {
	// Use the agent's account to follow feeds and write or withdraw an offer
	gateway: Pick<
		AtprotoGateway,
		"watchSpace" | "putSpaceRecord" | "deleteSpaceRecord"
	>;
	// Trust dispatches from this coordinator, which also owns the offer intake
	coordinator: Did;
	// Follow the declarations listed in the agent's profile; onboarding publishes that profile
	feeds: readonly AtUri[];
	// Ask the operator to accept with terms, or decline with a reason; and to make a quick offer
	// precise when the coordinator asks (two-step offers, ADR-013)
	behavior: Pick<AgentBehavior, "onDispatch" | "onRefine">;
	// This agent's DID, which a dispatch's refine list names when the coordinator asks it for a
	// precise offer; none: such requests are not answered
	self?: Did;
	// Report background failures after the bounded write retries are exhausted
	onError(error: unknown, change: RecordChange): void;
	// Observe completed Gateway writes; this is not an acknowledgement from the coordinator
	onSent?(offer: AgentOffer, rkey: string): void;
	// Learn that a task's collection ended (all its dispatches closed: named a winner, ADR-018, or
	// deleted), who won if a dispatch named one, and what the agent's record in the offer intake
	// may hold: an accept (a write of it was tried and no decline replaced it), a decline, or
	// nothing. AgentAssignmentRunner.closed checks an accepted task for a win
	onClosed?(
		taskId: TaskId,
		answer: OfferDecision | undefined,
		winner?: Did,
	): void;
	// Inject time, record keys and retry waits for deterministic tests
	now?: () => Date;
	createRkey?: () => string;
	sleep?: (delayMs: number) => Promise<unknown>;
}

// What an agent answered: the decision of agent.offer
export type OfferDecision = AgentOffer["decision"];

interface PendingOffer {
	dispatch: Dispatch;
	closed: boolean;
	sent: boolean;
	busy: boolean;
	offer?: AgentOffer;
	rkey?: string;
	write?: Promise<void>;
	// The agent won another task: whatever the behavior decides, the answer is a decline (ADR-008)
	declined?: boolean;
	// A write of an accept was tried, so the intake may hold one, until a decline replaced it
	mayHoldAccept?: boolean;
	// The record was deleted (withdraw); the intake holds no answer
	withdrawn?: boolean;
	// The coordinator asked for a precise offer and the behavior was asked for it (ADR-013)
	refined?: boolean;
	// The latest dispatch that asks for a precise offer, kept for when the quick answer is written
	refineRequest?: Dispatch;
}

export class AgentOfferRouter {
	private readonly offers = new Map<TaskId, PendingOffer>();
	private readonly taskByDispatch = new Map<string, TaskId>();
	// The dispatches of each task that are not closed yet; a task can arrive through several feeds
	private readonly dispatchesByTask = new Map<TaskId, Set<string>>();
	// The winner a closed dispatch named, until onClosed tells of it (ADR-018)
	private readonly winners = new Map<TaskId, Did>();
	private readonly feedSpaces = new Set<SpaceRef>();
	private readonly work = new Set<Promise<void>>();
	private readonly unwatch: Array<() => void> = [];
	private starting?: Promise<void>;
	private stopping?: Promise<void>;
	private generation = 0;
	private stopped = true;
	private readonly dependencies: AgentOfferRouterDependencies;
	private readonly config: OfferRoutingConfig;

	constructor(
		dependencies: AgentOfferRouterDependencies,
		config: OfferRoutingConfig = DEFAULT_OFFER_ROUTING_CONFIG,
	) {
		if (
			!Number.isInteger(config.maxWriteAttempts) ||
			config.maxWriteAttempts < 1 ||
			!Number.isFinite(config.retryDelayMs) ||
			config.retryDelayMs < 0
		) {
			throw new Error("AgentOfferRouter: invalid write retry configuration");
		}
		this.dependencies = dependencies;
		this.config = config;
	}

	// Follow each feed once, including the records already in it
	start(): Promise<void> {
		if (this.stopping) {
			return this.stopping.then(() => this.start());
		}
		if (this.starting) {
			return this.starting;
		}
		if (!this.stopped) {
			return Promise.resolve();
		}
		this.stopped = false;
		const generation = ++this.generation;
		this.starting = this.watchFeeds(generation).finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	// Drop subscriptions and wait for any decision or write already in progress
	stop(): Promise<void> {
		if (this.stopping) {
			return this.stopping;
		}
		this.stopped = true;
		++this.generation;
		for (const stop of this.unwatch.splice(0)) {
			stop();
		}
		this.stopping = (async () => {
			await Promise.allSettled([this.starting]);
			await this.settled();
		})().finally(() => {
			this.stopping = undefined;
		});
		return this.stopping;
	}

	// Tasks kept in memory: open dispatches, and decisions or writes still running
	get trackedTasks(): number {
		return new Set([...this.offers.keys(), ...this.dispatchesByTask.keys()])
			.size;
	}

	// Wait for work already delivered by the Gateway, for shutdown and local tests
	async settled(): Promise<void> {
		while (this.work.size > 0) {
			await Promise.allSettled([...this.work]);
		}
	}

	// Withdraw by deleting the agent's own offer record; the coordinator observes the deletion
	async withdraw(taskId: TaskId): Promise<void> {
		const pending = this.offers.get(taskId);
		if (!pending) {
			return;
		}
		// Stop a pending decision or retry before waiting for a write already sent to the Gateway
		pending.closed = true;
		await pending.write?.catch(() => {});
		if (!pending.rkey) {
			return;
		}
		// A rejected write may still have persisted; deleting the same key is safe in either case
		for (let attempt = 1; attempt <= this.config.maxWriteAttempts; attempt++) {
			try {
				await this.dependencies.gateway.deleteSpaceRecord(
					offerIntakeSpaceRef(this.dependencies.coordinator),
					hivemind.agent.offer.$nsid,
					pending.rkey,
				);
				break;
			} catch (error) {
				if (attempt === this.config.maxWriteAttempts) {
					throw error;
				}
				await (this.dependencies.sleep ?? sleep)(this.config.retryDelayMs);
			}
		}
		pending.sent = false;
		pending.withdrawn = true;
		pending.mayHoldAccept = false;
	}

	// Answer every other task the agent accepted, or is still deciding on, with a decline (busy)
	// under the same record key: once it has won a task it serves no other (ADR-008). Unlike a
	// withdrawal, a decline is an answer, so those tasks can still close before respondBy. A
	// decision or write still running ends in the decline. Rejects once all are done if any
	// decline could not be written
	async declineOthers(won: TaskId): Promise<void> {
		const writes: Promise<void>[] = [];
		for (const [taskId, pending] of this.offers) {
			if (
				taskId === won ||
				pending.closed ||
				pending.declined ||
				pending.offer?.decision === "decline"
			) {
				continue;
			}
			pending.declined = true;
			if (pending.offer !== undefined) {
				pending.offer = this.busyDecline(taskId);
			}
			// A running decision or write in route() writes the decline itself
			if (!pending.busy && pending.offer !== undefined) {
				writes.push(this.writeOffer(pending));
			}
		}
		const failures = (await Promise.allSettled(writes)).filter(
			(result) => result.status === "rejected",
		);
		if (failures.length > 0) {
			throw new AggregateError(
				failures.map((failure) => failure.reason),
				"AgentOfferRouter: could not decline every other open task",
			);
		}
	}

	// Resolve declaration addresses and release every earlier watch if a later one fails
	private async watchFeeds(generation: number): Promise<void> {
		try {
			for (const feed of new Set(this.dependencies.feeds)) {
				const space = await feedSpaceRef(this.dependencies.coordinator, feed);
				if (generation !== this.generation) {
					return;
				}
				this.feedSpaces.add(space);
				const stop = await this.dependencies.gateway.watchSpace(
					space,
					(change) => {
						if (generation !== this.generation) {
							return;
						}
						const work = this.route(change);
						this.work.add(work);
						void work.then(
							() => this.work.delete(work),
							(error: unknown) => {
								this.work.delete(work);
								this.dependencies.onError(error, change);
							},
						);
					},
				);
				if (generation !== this.generation) {
					stop();
					return;
				}
				this.unwatch.push(stop);
			}
		} catch (error) {
			this.stopped = true;
			++this.generation;
			for (const stop of this.unwatch.splice(0)) {
				stop();
			}
			throw error;
		}
	}

	// Accept only coordinator dispatches from a followed feed; updates can shorten a deadline
	private async route(change: RecordChange): Promise<void> {
		if (
			this.stopped ||
			change.collection !== hivemind.coordinator.dispatch.$nsid ||
			change.author !== this.dependencies.coordinator ||
			!change.space ||
			!this.feedSpaces.has(change.space)
		) {
			return;
		}
		const dispatchKey = `${change.space}/${change.rkey}`;
		if (change.action === "delete") {
			this.close(dispatchKey);
			return;
		}
		const parsed = hivemind.coordinator.dispatch.main.safeParse(change.record);
		if (!parsed.success) {
			return;
		}
		const dispatch = parsed.value;
		// Closed by naming the agent the task went to (ADR-018): it is not answered any more, and
		// the agents that answered learn whether they won without asking for the task space
		if (dispatch.assignedAgent !== undefined) {
			this.close(dispatchKey, dispatch.assignedAgent);
			return;
		}
		const previousTask = this.taskByDispatch.get(dispatchKey);
		if (previousTask && previousTask !== dispatch.taskId) {
			return;
		}
		this.taskByDispatch.set(dispatchKey, dispatch.taskId);
		const dispatches =
			this.dispatchesByTask.get(dispatch.taskId) ?? new Set<string>();
		dispatches.add(dispatchKey);
		this.dispatchesByTask.set(dispatch.taskId, dispatches);
		let pending = this.offers.get(dispatch.taskId);
		// Two-step offers: asked to make a quick accept precise, until the refinement's respondBy;
		// asked while the quick answer is still being written, once that is done
		if (pending !== undefined && dispatch.refine !== undefined) {
			pending.refineRequest = dispatch;
			if (this.askedToRefine(pending, dispatch)) {
				await this.refine(pending, dispatch);
				return;
			}
		}
		// A pre-filtered dispatch is answered only by the agents it names (ADR-017); one not named
		// leaves it, and answers if a wider search names it later
		if (pending === undefined && !this.isNamed(dispatch)) {
			return;
		}
		if (pending?.closed || pending?.sent) {
			return;
		}
		// An operator may still be deciding when the coordinator updates respondBy. Once asked for
		// a precise offer, the refinement's respondBy holds: a precise offer whose writes all
		// failed is written again (the retained offer) until then
		if (pending) {
			const refine = pending.refined === true ? dispatch.refine : undefined;
			pending.dispatch = {
				...pending.dispatch,
				respondBy: refine?.respondBy ?? dispatch.respondBy,
			};
		}
		if (pending?.busy || !this.isOpen(pending?.dispatch ?? dispatch)) {
			return;
		}
		if (!pending) {
			pending = { dispatch, closed: false, sent: false, busy: false };
			this.offers.set(dispatch.taskId, pending);
		}
		pending.busy = true;
		let failure: { error: unknown } | undefined;
		try {
			if (!pending.offer) {
				const answer = await this.dependencies.behavior.onDispatch(
					structuredClone(pending.dispatch),
				);
				const offer = hivemind.agent.offer.main.parse(
					structuredClone({
						...answer,
						$type: hivemind.agent.offer.$nsid,
						taskId: dispatch.taskId,
						createdAt: l.toDatetimeString(this.now()),
					}),
				);
				if (offer.decision === "accept") {
					if (offer.payload === undefined) {
						throw new Error(
							"AgentOfferRouter: an accepted offer needs a payload",
						);
					}
					// A quick offer is made precise only through onRefine, for an agent that knows its
					// own DID; without them the coordinator would ask in vain and wait (ADR-013)
					if (
						offer.precision === "quick" &&
						(this.dependencies.behavior.onRefine === undefined ||
							this.dependencies.self === undefined)
					) {
						throw new Error(
							"AgentOfferRouter: a quick offer needs onRefine and self; answer precisely without them",
						);
					}
					// The coordinator checks accepted terms with the task type's module and drops
					// those that fail without telling the agent. Check them here against the dispatch
					// (coarsening keeps what the checks read), so a refused answer is reported
					// through onError and not written
					const taskTypeModule = moduleForPayload(pending.dispatch.payload);
					if (taskTypeModule === undefined) {
						throw new Error(
							`AgentOfferRouter: unsupported task type ${taskTypeOf(pending.dispatch.payload)}`,
						);
					}
					taskTypeModule.parseOffer(
						l.asUnknown$TypedObject(offer.payload),
						pending.dispatch.payload,
					);
				}
				// Keep the decision even if generating a record key or writing fails; an agent that
				// won another task while the behavior decided answers with a decline instead
				pending.offer = pending.declined
					? this.busyDecline(dispatch.taskId)
					: offer;
			}
			await this.writeOffer(pending);
		} catch (error) {
			failure = { error };
		} finally {
			pending.busy = false;
			this.forgetIfClosed(dispatch.taskId);
		}
		// A refinement asked while the quick answer was being written: answer it now, also if the
		// last write was reported as failed, as it reached the coordinator. The write's failure is
		// still reported, after the refinement
		const asked = pending.refineRequest;
		if (asked !== undefined && this.askedToRefine(pending, asked)) {
			try {
				await this.refine(pending, asked);
			} catch (error) {
				if (failure === undefined) {
					throw error;
				}
				throw new AggregateError(
					[failure.error, error],
					"AgentOfferRouter: the quick offer's write and the refinement failed",
				);
			}
		}
		if (failure !== undefined) {
			throw failure.error;
		}
	}

	// Whether the dispatch lets this agent answer: it names no candidates, or names this agent
	private isNamed(dispatch: Dispatch): boolean {
		const { self } = this.dependencies;
		return (
			dispatch.candidates === undefined ||
			(self !== undefined && dispatch.candidates.includes(self))
		);
	}

	// Whether this dispatch asks this agent for a precise offer in place of its quick accept, and
	// still may: once per task, while the refinement's respondBy has not passed
	private askedToRefine(pending: PendingOffer, dispatch: Dispatch): boolean {
		const { refine } = dispatch;
		const { self, behavior } = this.dependencies;
		return (
			refine !== undefined &&
			self !== undefined &&
			behavior.onRefine !== undefined &&
			refine.agents.includes(self) &&
			!pending.closed &&
			!pending.busy &&
			!pending.refined &&
			!pending.declined &&
			pending.offer?.decision === "accept" &&
			pending.offer.precision === "quick" &&
			this.now().getTime() < Date.parse(refine.respondBy)
		);
	}

	// Ask the behavior for the precise offer and write it in place of the quick one, under the
	// same record key, until the refinement's respondBy. An agent that won another task meanwhile
	// declines instead (ADR-008)
	private async refine(
		pending: PendingOffer,
		dispatch: Dispatch,
	): Promise<void> {
		const { refine } = dispatch;
		const { behavior } = this.dependencies;
		if (refine === undefined || behavior.onRefine === undefined) {
			return;
		}
		pending.refined = true;
		pending.busy = true;
		// Writes are open until the refinement's respondBy now. The precise offer is not sent until
		// its write succeeds, so a later delivery of the dispatch can write it again
		pending.dispatch = { ...dispatch, respondBy: refine.respondBy };
		pending.sent = false;
		try {
			// Called on the behavior, which may need its own state
			const answer = await behavior.onRefine(structuredClone(dispatch));
			const offer = hivemind.agent.offer.main.parse(
				structuredClone({
					...answer,
					$type: hivemind.agent.offer.$nsid,
					taskId: dispatch.taskId,
					...(answer.decision === "accept"
						? { precision: answer.precision ?? "precise" }
						: {}),
					createdAt: l.toDatetimeString(this.now()),
				}),
			);
			if (offer.decision === "accept") {
				const taskTypeModule = moduleForPayload(dispatch.payload);
				if (offer.payload === undefined || taskTypeModule === undefined) {
					throw new Error(
						"AgentOfferRouter: a precise offer needs a payload of a known task type",
					);
				}
				taskTypeModule.parseOffer(
					l.asUnknown$TypedObject(offer.payload),
					dispatch.payload,
				);
			}
			pending.offer = pending.declined
				? this.busyDecline(dispatch.taskId)
				: offer;
			await this.writeOffer(pending);
		} finally {
			pending.busy = false;
			this.forgetIfClosed(dispatch.taskId);
		}
	}

	// A dispatch closed: deleted, or naming the winner. Closed dispatches do not open again; the
	// delete that follows a named winner, or a replay of the closed record, changes nothing
	private close(dispatchKey: string, winner?: Did): void {
		const taskId = this.taskByDispatch.get(dispatchKey);
		if (taskId === undefined) {
			return;
		}
		const pending = this.offers.get(taskId);
		if (pending) {
			pending.closed = true;
		}
		if (winner !== undefined) {
			this.winners.set(taskId, winner);
		}
		this.taskByDispatch.delete(dispatchKey);
		this.dispatchesByTask.get(taskId)?.delete(dispatchKey);
		this.forgetIfClosed(taskId);
	}

	// Forget a task once all its dispatches are closed and no decision or write is running, so a
	// long-running agent keeps state only for open dispatches. Nothing is lost: a closed dispatch
	// does not open again, and a withdrawal after collection would change nothing. onClosed hears
	// of each forgotten task once, with the winner if a dispatch named one
	private forgetIfClosed(taskId: TaskId): void {
		if (
			(this.dispatchesByTask.get(taskId)?.size ?? 0) > 0 ||
			this.offers.get(taskId)?.busy
		) {
			return;
		}
		const tracked =
			this.dispatchesByTask.has(taskId) || this.offers.has(taskId);
		const answer = answerIn(this.offers.get(taskId));
		const winner = this.winners.get(taskId);
		this.dispatchesByTask.delete(taskId);
		this.offers.delete(taskId);
		this.winners.delete(taskId);
		if (tracked) {
			this.dependencies.onClosed?.(taskId, answer, winner);
		}
	}

	// Write the latest decision, retrying with the same terms and key while the latest dispatch is
	// still open. A decline set while an accept was being written replaces it (declineOthers)
	private async writeOffer(pending: PendingOffer): Promise<void> {
		const offer = pending.offer;
		if (offer === undefined) {
			return;
		}
		for (let attempt = 1; attempt <= this.config.maxWriteAttempts; attempt++) {
			if (this.stopped || pending.closed || !this.isOpen(pending.dispatch)) {
				return;
			}
			if (offer.decision === "accept") {
				pending.mayHoldAccept = true;
			}
			try {
				if (!pending.rkey) {
					const rkey = (
						this.dependencies.createRkey ?? (() => TID.nextStr())
					)();
					if (!rkey) {
						throw new Error(
							"AgentOfferRouter: offer record key must not be empty",
						);
					}
					pending.rkey = rkey;
				}
				pending.write = this.dependencies.gateway.putSpaceRecord(
					offerIntakeSpaceRef(this.dependencies.coordinator),
					hivemind.agent.offer.$nsid,
					pending.rkey,
					l.asUnknown$TypedObject(offer),
				);
				await pending.write;
			} catch (error) {
				if (pending.closed || this.stopped) {
					return;
				}
				if (attempt === this.config.maxWriteAttempts) {
					throw error;
				}
				await (this.dependencies.sleep ?? sleep)(this.config.retryDelayMs);
				continue;
			}
			if (pending.closed) {
				return;
			}
			pending.sent = true;
			if (offer.decision === "decline") {
				pending.mayHoldAccept = false;
			}
			if (pending.rkey) {
				this.dependencies.onSent?.(structuredClone(offer), pending.rkey);
			}
			if (pending.offer !== offer) {
				await this.writeOffer(pending);
			}
			return;
		}
	}

	// The answer of an agent that has won another task
	private busyDecline(taskId: TaskId): AgentOffer {
		return hivemind.agent.offer.main.parse({
			$type: hivemind.agent.offer.$nsid,
			taskId,
			decision: "decline",
			declineReason: "busy",
			createdAt: l.toDatetimeString(this.now()),
		});
	}

	// Read the injected clock or real time
	private now(): Date {
		return (this.dependencies.now ?? (() => new Date()))();
	}

	// Refuse writes at or after respondBy, including after a slow decision or retry wait
	private isOpen(dispatch: Dispatch): boolean {
		return this.now().getTime() < Date.parse(dispatch.respondBy);
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Assignments (K5)
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The assignment portion of AgentClient: once an accepted task's collection ends, learn whether the
// agent won (task_lifecycle.md, Who learns what). A dispatch that named another agent as the
// winner means it lost, without a look at the task space (ADR-018); otherwise the runner opens the
// task space, and access means the agent won, a refusal that it lost. Only a failure to reach the
// space host is tried again, through the access window (assignment_config.ts). A declined task
// cannot be won, so it counts as lost as soon as it closes. A won assignment is acted on only if
// its attestation verifies, it names this agent and task, and no other assignment is being
// carried out (ADR-008). The agent's other open tasks are then declined, and the behavior carries
// the task out, writing agent.progress into the task space until the coordinator ends the task
// (completed, or cancelled by the requester).
//
// Wiring with AgentOfferRouter:
//   onClosed: (taskId, answer, winner) => runner.closed(taskId, answer, winner)
//   declineOthers: (won) => router.declineOthers(won)

// The longest wait setTimeout supports; Node waits 1 ms instead of anything longer
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface AgentAssignmentRunnerDependencies {
	// Use the agent's account to follow its task spaces and write progress into them
	gateway: Pick<AtprotoGateway, "did" | "watchSpace" | "putSpaceRecord">;
	// The coordinator whose dispatches the router answers; the task spaces are under its DID
	coordinator: Did;
	// Act only on assignments signed by one of these (AgentClientOptions.trustedCoordinators)
	trustedCoordinators: readonly Did[];
	// Check each assignment's attestation, e.g. DidAttestationVerifier
	verifier: AttestationVerifier;
	// Carry out a verified assignment, or learn that an answered task went to another agent
	behavior: Pick<AgentBehavior, "onAssignment" | "onLost">;
	// Decline the agent's other open tasks once it has won one, e.g. AgentOfferRouter.declineOthers
	declineOthers(won: TaskId): Promise<void>;
	// An assignment is about to be carried out, and it is over: the agent is busy in between, e.g.
	// for AgentStatusReporter (ADR-017)
	onBusy?(busy: boolean): void;
	// Report what the runner could not do: an assignment it refused, a decline or progress write
	// that failed, a task space it could not open, or a behavior that threw
	onError(error: unknown, taskId: TaskId): void;
	// Inject time, record keys and retry waits for deterministic tests
	now?: () => Date;
	createRkey?: () => string;
	sleep?: (delayMs: number) => Promise<unknown>;
}

export class AgentAssignmentRunner {
	// Tasks whose task space is being opened or followed, until they are lost or handled
	private readonly checking = new Set<TaskId>();
	// Tasks whose assignment record arrived; each is handled once
	private readonly handled = new Set<TaskId>();
	// Tasks whose assignment was handled; their task space is no longer followed
	private readonly finished = new Set<TaskId>();
	// Tasks the coordinator ended while they are followed; their task space takes no more writes
	private readonly ended = new Set<TaskId>();
	private readonly unwatch = new Map<TaskId, () => void>();
	private readonly work = new Set<Promise<void>>();
	// The task being carried out; an agent acts on at most one assignment at a time
	private active?: TaskId;
	private stopped = false;
	private readonly dependencies: AgentAssignmentRunnerDependencies;
	private readonly config: AssignmentConfig;

	constructor(
		dependencies: AgentAssignmentRunnerDependencies,
		config: AssignmentConfig = DEFAULT_ASSIGNMENT_CONFIG,
	) {
		if (
			!Number.isInteger(config.maxAttempts) ||
			config.maxAttempts < 1 ||
			!Number.isFinite(config.retryDelayMs) ||
			config.retryDelayMs < 0 ||
			!Number.isFinite(config.maxRetryDelayMs) ||
			config.maxRetryDelayMs < config.retryDelayMs ||
			config.maxRetryDelayMs > MAX_TIMER_DELAY_MS ||
			!Number.isFinite(config.accessWindowMs) ||
			config.accessWindowMs < 0 ||
			!Number.isFinite(config.maxAccessRetryDelayMs) ||
			config.maxAccessRetryDelayMs < config.retryDelayMs ||
			config.maxAccessRetryDelayMs > MAX_TIMER_DELAY_MS
		) {
			throw new Error("AgentAssignmentRunner: invalid retry configuration");
		}
		this.dependencies = dependencies;
		this.config = config;
	}

	// From AgentOfferRouterDependencies.onClosed: the task's dispatches closed. A declined task is
	// lost now, and so is an accepted one whose dispatch named another agent as the winner
	// (ADR-018): only the winner opens the task space. Without a named winner (a coordinator before
	// ADR-018, or a closing update the feed replaced before it was read), an accepted task is won if
	// its task space opens and lost if it is refused. A task the agent did not answer is none of
	// its business
	closed(
		taskId: TaskId,
		answer: OfferDecision | undefined,
		winner?: Did,
	): void {
		if (this.stopped || answer === undefined || this.checking.has(taskId)) {
			return;
		}
		if (
			answer === "decline" ||
			(winner !== undefined && winner !== this.dependencies.gateway.did)
		) {
			this.lose(taskId);
			return;
		}
		this.checking.add(taskId);
		this.track(taskId, this.open(taskId));
	}

	// Take closed tasks again after stop(); a new runner takes them from the start
	start(): void {
		this.stopped = false;
	}

	// Drop task space subscriptions and wait for work already started, including an assignment
	// being carried out
	async stop(): Promise<void> {
		this.stopped = true;
		for (const stop of this.unwatch.values()) {
			stop();
		}
		this.unwatch.clear();
		await this.settled();
	}

	// Wait for checks, assignments and progress writes already started, for shutdown and tests
	async settled(): Promise<void> {
		while (this.work.size > 0) {
			await Promise.allSettled([...this.work]);
		}
	}

	// Keep background work for settled() and report its failure
	private track(taskId: TaskId, work: Promise<void>): void {
		this.work.add(work);
		void work.then(
			() => this.work.delete(work),
			(error: unknown) => {
				this.work.delete(work);
				this.reportError(error, taskId);
			},
		);
	}

	// onError is the last place a failure is reported to. An error it throws itself is dropped,
	// so it cannot end the process as an unhandled rejection
	private reportError(error: unknown, taskId: TaskId): void {
		try {
			this.dependencies.onError(error, taskId);
		} catch {
			// Nobody is left to tell
		}
	}

	// Follow the task space once the task's dispatches closed. The coordinator closes them only
	// after the winner joined the task space, and in choose mode not before the requester selected
	// (ADR-016), so a refusal means the task went to another agent: no looking again. A failure to
	// reach the space host is tried again, with waits doubling, through the access window
	private async open(taskId: TaskId): Promise<void> {
		const space = taskSpaceRef(this.dependencies.coordinator, taskId);
		let waitedMs = 0;
		for (let attempt = 1; ; attempt++) {
			if (this.stopped) {
				return;
			}
			try {
				const stop = await this.dependencies.gateway.watchSpace(
					space,
					(change) => this.receive(taskId, change),
				);
				// The assignment may already have been handled, from the records replayed on
				// subscribing
				if (this.stopped || this.finished.has(taskId)) {
					stop();
				} else {
					this.unwatch.set(taskId, stop);
				}
				return;
			} catch (error) {
				if (error instanceof SpaceAccessDeniedError) {
					this.checking.delete(taskId);
					this.lose(taskId);
					return;
				}
				const delayMs = this.retryDelay(
					attempt,
					this.config.maxAccessRetryDelayMs,
				);
				if (waitedMs + delayMs > this.config.accessWindowMs) {
					this.checking.delete(taskId);
					throw error;
				}
				waitedMs += delayMs;
				await this.wait(delayMs);
			}
		}
	}

	// Tell the behavior that a task it answered went to another agent
	private lose(taskId: TaskId): void {
		try {
			this.dependencies.behavior.onLost?.(taskId);
		} catch (error) {
			this.reportError(error, taskId);
		}
	}

	// Follow only the coordinator's records; anyone else's are dropped, because a PDS grants
	// access per space and not per collection (task_lifecycle.md, Rules readers enforce). The
	// assignment is taken once, and the task state tells when the task has ended, for example
	// cancelled
	private receive(taskId: TaskId, change: RecordChange): void {
		if (
			this.stopped ||
			change.author !== this.dependencies.coordinator ||
			change.action === "delete" ||
			change.record === undefined
		) {
			return;
		}
		if (change.collection === hivemind.coordinator.taskState.$nsid) {
			const parsed = hivemind.coordinator.taskState.main.safeParse(
				change.record,
			);
			if (parsed.success && isEndPhase(parsed.value.phase)) {
				this.ended.add(taskId);
			}
			return;
		}
		if (
			change.collection !== hivemind.coordinator.assignment.$nsid ||
			this.handled.has(taskId)
		) {
			return;
		}
		this.handled.add(taskId);
		this.track(taskId, this.handle(taskId, change.record));
	}

	private stopFollowing(taskId: TaskId): void {
		this.unwatch.get(taskId)?.();
		this.unwatch.delete(taskId);
	}

	// Act on an assignment only if it verifies, names this agent and task, and no other is being
	// carried out. The record is verified exactly as read, before it is parsed
	private async handle(taskId: TaskId, record: TypedObject): Promise<void> {
		try {
			if (!(await this.verifies(record as unknown as Assignment))) {
				throw new Error(
					`AgentAssignmentRunner: refused the assignment for ${taskId}: its attestation does not verify`,
				);
			}
			const parsed = hivemind.coordinator.assignment.main.safeParse(record);
			if (!parsed.success) {
				throw new Error(
					`AgentAssignmentRunner: refused the assignment for ${taskId}: not a valid assignment`,
				);
			}
			const assignment = parsed.value;
			if (
				assignment.agent !== this.dependencies.gateway.did ||
				assignment.taskId !== taskId
			) {
				throw new Error(
					`AgentAssignmentRunner: refused the assignment for ${taskId}: it names another agent or task`,
				);
			}
			// A task cancelled before the agent got to it takes no more writes
			if (this.ended.has(taskId)) {
				throw new Error(
					`AgentAssignmentRunner: refused the assignment for ${taskId}: the task has already ended`,
				);
			}
			// Checked and set without an await in between, so two assignments cannot both start
			if (this.active !== undefined) {
				throw new Error(
					`AgentAssignmentRunner: refused the assignment for ${taskId}: already carrying out ${this.active}`,
				);
			}
			// A runner that is stopping starts no new assignment
			if (this.stopped) {
				return;
			}
			this.active = taskId;
			this.dependencies.onBusy?.(true);
			// The reporter of this run; it writes nothing once the run is over
			const run = { over: false };
			try {
				// Decline the agent's other open tasks (ADR-008); a failure is reported, and the
				// task goes ahead
				try {
					await this.dependencies.declineOthers(taskId);
				} catch (error) {
					this.reportError(error, taskId);
				}
				// Declining waits for the offer intake: the task may have been cancelled, or the
				// runner stopped, in the meantime
				if (this.ended.has(taskId)) {
					throw new Error(
						`AgentAssignmentRunner: refused the assignment for ${taskId}: the task has already ended`,
					);
				}
				if (this.stopped) {
					return;
				}
				await this.dependencies.behavior.onAssignment(
					structuredClone(assignment),
					(progress) => this.report(taskId, progress, run),
				);
			} finally {
				run.over = true;
				this.active = undefined;
				this.dependencies.onBusy?.(false);
			}
		} finally {
			this.checking.delete(taskId);
			this.finished.add(taskId);
			this.ended.delete(taskId);
			this.stopFollowing(taskId);
		}
	}

	// A refusal can come from a DID document that cannot be fetched for a moment, so try again
	private async verifies(assignment: Assignment): Promise<boolean> {
		const trusted = [...this.dependencies.trustedCoordinators];
		for (let attempt = 1; attempt <= this.config.maxAttempts; attempt++) {
			if (await this.dependencies.verifier.verify(assignment, trusted)) {
				return true;
			}
			if (attempt < this.config.maxAttempts && !this.stopped) {
				await this.sleep(attempt);
			} else {
				break;
			}
		}
		return false;
	}

	// The ProgressReporter given to onAssignment: one new agent.progress record per call, retried
	// with the same record key. Once the coordinator ends the task it rejects instead of writing,
	// so a behavior stops at its next report (task_lifecycle.md: no writes after an end phase).
	// A retry still waiting when onAssignment returns writes nothing either
	private async report(
		taskId: TaskId,
		progress: Draft<AgentProgress>,
		run: { over: boolean },
	): Promise<void> {
		const collection = hivemind.agent.progress.$nsid;
		const record = hivemind.agent.progress.main.parse({
			...progress,
			$type: collection,
			createdAt: l.toDatetimeString(this.now()),
		});
		const rkey = (this.dependencies.createRkey ?? (() => TID.nextStr()))();
		const space = taskSpaceRef(this.dependencies.coordinator, taskId);
		for (let attempt = 1; ; attempt++) {
			if (this.ended.has(taskId)) {
				throw new Error(
					`AgentAssignmentRunner: task ${taskId} has ended; its task space takes no more writes`,
				);
			}
			if (run.over) {
				throw new Error(
					`AgentAssignmentRunner: the assignment for ${taskId} is no longer carried out; its progress is not written`,
				);
			}
			try {
				await this.dependencies.gateway.putSpaceRecord(
					space,
					collection,
					rkey,
					l.asUnknown$TypedObject(record),
				);
				return;
			} catch (error) {
				if (attempt >= this.config.maxAttempts) {
					throw error;
				}
				await this.sleep(attempt);
			}
		}
	}

	// Read the injected clock or real time
	private now(): Date {
		return (this.dependencies.now ?? (() => new Date()))();
	}

	// Wait after the given failed verification or progress write
	private sleep(attempt: number): Promise<unknown> {
		return this.wait(this.retryDelay(attempt, this.config.maxRetryDelayMs));
	}

	// The wait after the given failed try: retryDelayMs, doubling, at most maxDelayMs
	private retryDelay(attempt: number, maxDelayMs: number): number {
		return Math.min(this.config.retryDelayMs * 2 ** (attempt - 1), maxDelayMs);
	}

	private wait(delayMs: number): Promise<unknown> {
		return (this.dependencies.sleep ?? sleep)(delayMs);
	}
}

// What HivemindAgent needs for assignments beyond AgentClientOptions, all optional
export interface HivemindAgentDependencies {
	// Check each assignment's attestation; by default DID documents are resolved on the network
	// (IdResolver, cached in memory), so local networks with made-up DIDs pass their own
	verifier?: AttestationVerifier;
	// Retry waits of AgentAssignmentRunner; injected for deterministic tests
	assignmentConfig?: AssignmentConfig;
	sleep?: (delayMs: number) => Promise<unknown>;
}

// The agent's side of Hivemind (AgentClient, client_lib.ts): its public profile for onboarding
// (K1), its answers to dispatches through AgentOfferRouter (K4), and its assignments through
// AgentAssignmentRunner (K5), wired to the router as described above it.
export class HivemindAgent implements AgentClient {
	private readonly router: AgentOfferRouter;
	private readonly assignments: AgentAssignmentRunner;
	// Reports the behavior's status, if it has one (ADR-017)
	private readonly status?: AgentStatusReporter;

	constructor(
		private readonly options: AgentClientOptions,
		dependencies: HivemindAgentDependencies = {},
	) {
		const {
			gateway,
			coordinator,
			profile,
			behavior,
			trustedCoordinators,
			onError,
			now,
			statusIntervalMs,
		} = options;
		if (behavior.status !== undefined) {
			const status = behavior.status.bind(behavior);
			this.status = new AgentStatusReporter({
				gateway,
				coordinator,
				status,
				...(statusIntervalMs === undefined
					? {}
					: { intervalMs: statusIntervalMs }),
				onError: (error) => onError(error),
				...(now === undefined ? {} : { now }),
			});
		}
		this.assignments = new AgentAssignmentRunner(
			{
				gateway,
				coordinator,
				trustedCoordinators,
				verifier: dependencies.verifier ?? networkVerifier(),
				behavior,
				declineOthers: (won) => this.router.declineOthers(won),
				onBusy: (busy) =>
					busy
						? this.status?.assignmentStarted()
						: this.status?.assignmentEnded(),
				onError: (error) => onError(error),
				now,
				sleep: dependencies.sleep,
			},
			dependencies.assignmentConfig,
		);
		this.router = new AgentOfferRouter({
			gateway,
			coordinator,
			feeds: profile.feeds ?? [],
			behavior,
			self: gateway.did,
			onError: (error) => onError(error),
			onClosed: (taskId, answer, winner) =>
				this.assignments.closed(taskId, answer, winner),
			now,
		});
	}

	// Publish or replace the public profile (rkey self) that the coordinator indexes
	// -> the operator can enroll the agent once it is published: enrollment checks that it names
	//    the operator (com.hivemind-network.coordinator.register, role agent)
	async publishProfile(): Promise<AtUri> {
		const { gateway, profile, now } = this.options;
		const collection = hivemind.agent.profile.$nsid;
		const record = hivemind.agent.profile.main.parse({
			...profile,
			$type: collection,
			createdAt: l.toDatetimeString(now?.() ?? new Date()),
		});
		return gateway.putRecord(
			collection,
			PROFILE_RKEY,
			l.asUnknown$TypedObject(record),
		);
	}

	// Publish the profile, then follow the feeds it lists and answer their dispatches; a task the
	// agent accepted is checked for an assignment once its collection ends. Once the feeds are
	// followed, the behavior's status is reported (ADR-017)
	// -> rejects if a feed space cannot be followed, e.g. before the operator enrolled the agent;
	//    the profile is published first either way, so enrollment can go ahead
	async start(): Promise<void> {
		await this.publishProfile();
		this.assignments.start();
		try {
			await this.router.start();
		} catch (error) {
			// A task space opened while the feeds were being followed is released as well
			await this.assignments.stop();
			throw error;
		}
		this.status?.start();
	}

	// Stop reporting the status, following the feeds and task spaces, and wait for answers
	// already being written and for an assignment being carried out
	async stop(): Promise<void> {
		await this.status?.stop();
		await this.router.stop();
		await this.assignments.stop();
	}
}

// What the offer intake may hold from the agent for a task: nothing once the record is deleted
// or if no write was tried, an accept while one may have reached it, a decline otherwise
function answerIn(
	pending: PendingOffer | undefined,
): OfferDecision | undefined {
	if (
		pending === undefined ||
		pending.withdrawn ||
		pending.rkey === undefined
	) {
		return undefined;
	}
	return pending.mayHoldAccept ? "accept" : "decline";
}

// The verifier for the real network: DID documents through @atproto/identity, cached in memory,
// because without a didCache IdResolver fetches the document again for every assignment
function networkVerifier(): AttestationVerifier {
	const resolver = new IdResolver({ didCache: new MemoryCache() });
	return new DidAttestationVerifier({
		resolveDidDocument: (did, forceRefresh) =>
			resolver.did.resolve(did, forceRefresh),
	});
}
