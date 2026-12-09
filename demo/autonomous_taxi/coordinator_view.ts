import * as hivemind from "../../core/protocol/generated/com/hivemind-network.js";
import type {
	ObservedRecord,
	ProtocolLogEntry,
} from "../../core/protocol/interfaces/internal/protocol_log.js";
import { isEndPhase } from "../../core/protocol/interfaces/internal/task_phases.js";
import type {
	CoordinatorTask,
	TaskOffer,
	TaskPhase,
	TaxiStatus,
} from "./demo_events.js";
import type { RequestOutcome } from "./request_monitor.js";

// What only the coordinator sees, read from its protocol log: for each task, the zones it called
// for offers in, the taxis the calls name, and every answer; for each taxi, what it is doing (idle, offered, assigned, on its
// way). The demo page shows it next to the rider's view, to make the routing visible. The observer
// must log records (includeRecords). A log without the offer intake (a crowd runs,
// ObserverConfig.followOfferIntake) has no answers; a ride in choose mode still gets the options
// its task state ranks for the rider as its offers.
// Used by: run_demo.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const OFFER = hivemind.agent.offer.$nsid;
const PROGRESS = hivemind.agent.progress.$nsid;
const DISPATCH = hivemind.coordinator.dispatch.$nsid;
const TASK_STATE = hivemind.coordinator.taskState.$nsid;
const ASSIGNMENT = hivemind.coordinator.assignment.$nsid;

// Tasks kept, the newest, and every task still running: a task is read while it runs, and the
// page asks for its own a while longer. The crowd alone starts several a minute, so a view that kept them all would grow for
// as long as the demo runs
const MAX_TASKS = 1_000;

// agent.progress statuses, as what the taxi does next; a finished ride frees it
const STATUS_OF_PROGRESS: Record<string, TaxiStatus> = {
	accepted: "assigned",
	enRoute: "enRoute",
	arrived: "arrived",
	inProgress: "inProgress",
	completed: "idle",
	failed: "idle",
};

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// View
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface CoordinatorViewHooks {
	// The zone (feed declaration AT-URI) a feed space belongs to
	zoneOfSpace(space: string): string | undefined;
	onTask(task: CoordinatorTask): void;
	// A taxi completed a ride, at the fare of its assignment's terms, in minor units
	onRideCompleted(agent: string, fareMinor: number): void;
	// A request was decided, once per task: assigned (after which search), or no taxi found
	onOutcome(outcome: RequestOutcome): void;
	onTaxiStatus(did: string, status: TaxiStatus): void;
	// A task ended while its taxi was still on the ride (the rider cancelled)
	onRideOver(taskId: string, agent: string): void;
}

export class CoordinatorView {
	private readonly tasks = new Map<string, CoordinatorTask>();
	private readonly statuses = new Map<string, TaxiStatus>();
	// The taxis that offered on each task and are not assigned to it
	private readonly offered = new Map<string, Set<string>>();
	// The task each assigned taxi holds, until the task ends
	private readonly holding = new Map<string, string>();
	// The fare each assigned task was assigned at, until the task ends
	private readonly fares = new Map<string, number>();
	// The tasks whose outcome has been reported, for as long as the task is kept
	private readonly decided = new Set<string>();
	// The search each task is in (taskState#search, ADR-017), until its outcome is known: the
	// coordinator's assigned state does not repeat it
	private readonly searches = new Map<string, number>();

	constructor(private readonly hooks: CoordinatorViewHooks) {}

	// The tasks seen so far: those still running, and of the ended ones the newest up to MAX_TASKS in all
	get allTasks(): CoordinatorTask[] {
		return [...this.tasks.values()];
	}

	// Read one entry of the protocol log; only records of a task matter here
	observe(entry: ProtocolLogEntry): void {
		if (entry.type !== "record" || entry.taskId === undefined) {
			return;
		}
		const { collection, action } = entry;
		if (collection === DISPATCH && action !== "delete") {
			this.noteDispatch(entry.taskId, entry);
		} else if (collection === OFFER) {
			this.noteOffer(entry.taskId, entry);
		} else if (collection === TASK_STATE && action !== "delete") {
			this.noteState(entry.taskId, entry.record);
		} else if (collection === ASSIGNMENT && action === "create") {
			const assignment = hivemind.coordinator.assignment.main.safeParse(
				entry.record,
			);
			if (assignment.success) {
				const { agent, terms } = assignment.value;
				this.update({ ...this.taskOf(entry.taskId), assignedAgent: agent });
				const { priceMinor } = answerOf(agent, {
					decision: "accept",
					payload: terms,
				});
				if (priceMinor !== undefined) {
					this.fares.set(entry.taskId, priceMinor);
				}
				this.offered.get(entry.taskId)?.delete(agent);
				this.holding.set(agent, entry.taskId);
				this.setStatus(agent, "assigned");
			}
		} else if (collection === PROGRESS && action !== "delete") {
			const progress = hivemind.agent.progress.main.safeParse(entry.record);
			const status = progress.success
				? STATUS_OF_PROGRESS[progress.value.status]
				: undefined;
			// Only for the task the taxi holds: a report that trails a task already ended (a
			// cancelled ride) says nothing about what the taxi does now
			if (
				status !== undefined &&
				this.holding.get(entry.author) === entry.taskId
			) {
				this.setStatus(entry.author, status);
				if (status === "idle") {
					this.holding.delete(entry.author);
				}
			}
		}
	}

	// A call for offers in a feed space, new or widened to the next batch: one more zone the task
	// went to, and the taxis it names (ADR-017)
	private noteDispatch(
		taskId: string,
		{ space, record }: ObservedRecord,
	): void {
		const zone =
			space === undefined ? undefined : this.hooks.zoneOfSpace(space);
		const task = this.taskOf(taskId);
		const newZone = zone !== undefined && !task.dispatchedZones.includes(zone);
		const named = candidatesOf(record);
		const candidates =
			named === undefined
				? task.candidates
				: [...new Set([...(task.candidates ?? []), ...named])];
		if (!newZone && candidates?.length === task.candidates?.length) {
			return;
		}
		this.update({
			...task,
			dispatchedZones: newZone
				? [...task.dispatchedZones, zone]
				: task.dispatchedZones,
			...(candidates === undefined ? {} : { candidates }),
		});
	}

	// An answer, written, changed or withdrawn; an accept makes the taxi offered
	private noteOffer(taskId: string, entry: ObservedRecord): void {
		const task = this.taskOf(taskId);
		const others = task.offers.filter(({ agent }) => agent !== entry.author);
		const offered = this.offered.get(taskId) ?? new Set<string>();
		this.offered.set(taskId, offered);
		if (entry.action === "delete") {
			offered.delete(entry.author);
			this.freeIfOffered(entry.author);
			this.update({ ...task, offers: others });
			return;
		}
		const offer = offerOf(entry.author, entry.record);
		if (offer === undefined) {
			return;
		}
		if (offer.decision === "accept") {
			offered.add(entry.author);
			if ((this.statuses.get(entry.author) ?? "idle") === "idle") {
				this.setStatus(entry.author, "offered");
			}
		}
		this.update({ ...task, offers: [...others, offer] });
	}

	// The task's phase; once it leaves collecting for good, the taxis that offered and were not
	// assigned are free again
	private noteState(taskId: string, record: unknown): void {
		const state = hivemind.coordinator.taskState.main.safeParse(record);
		if (!state.success) {
			return;
		}
		const { phase, respondBy, options = [], search } = state.value;
		const task = this.taskOf(taskId);
		// The options ranked for the rider (choose mode), as offers where the answers themselves
		// were not read; their taxis offered
		const known = new Set(task.offers.map(({ agent }) => agent));
		const ranked = options
			.filter(({ agent }) => !known.has(agent))
			.map(({ agent, terms }) =>
				answerOf(agent, { decision: "accept", payload: terms }),
			);
		if (ranked.length > 0) {
			const offered = this.offered.get(taskId) ?? new Set<string>();
			this.offered.set(taskId, offered);
			for (const { agent } of ranked) {
				offered.add(agent);
				if ((this.statuses.get(agent) ?? "idle") === "idle") {
					this.setStatus(agent, "offered");
				}
			}
		}
		this.update({
			...task,
			phase: phase as TaskPhase,
			...(respondBy === undefined ? {} : { respondBy }),
			...(ranked.length === 0 ? {} : { offers: [...task.offers, ...ranked] }),
		});
		if (phase === "assigned" || isEndPhase(phase)) {
			for (const agent of this.offered.get(taskId) ?? []) {
				this.freeIfOffered(agent);
			}
			this.offered.delete(taskId);
		}
		// The task is over, also without a last report from its taxi (the rider cancelled, the
		// taxi did not start): the taxi holds nothing any more
		const assigned = this.taskOf(taskId).assignedAgent;
		if (search !== undefined && !this.decided.has(taskId)) {
			this.searches.set(taskId, search.batch);
		}
		this.noteOutcome(taskId, phase, assigned !== undefined);
		if (isEndPhase(phase)) {
			this.searches.delete(taskId);
		}
		// A completed ride is paid for, once: its fare is forgotten with the task's end
		const fare = this.fares.get(taskId);
		if (isEndPhase(phase)) {
			this.fares.delete(taskId);
		}
		if (phase === "completed" && assigned !== undefined && fare !== undefined) {
			this.hooks.onRideCompleted(assigned, fare);
		}
		if (
			isEndPhase(phase) &&
			assigned !== undefined &&
			this.holding.get(assigned) === taskId
		) {
			this.holding.delete(assigned);
			this.setStatus(assigned, "idle");
			this.hooks.onRideOver(taskId, assigned);
		}
	}

	// The task's outcome, reported once: assigned as soon as a state says so (the assigned phase,
	// or a later one of a task with an assignment, where the assigned state itself was not seen),
	// after the search its latest state named; or no taxi found. Other ends (cancelled before an
	// assignment, expired, no coverage) are neither
	private noteOutcome(
		taskId: string,
		phase: string,
		hasAssignment: boolean,
	): void {
		if (this.decided.has(taskId)) {
			return;
		}
		const assigned =
			phase === "assigned" ||
			(hasAssignment && (phase === "completed" || phase === "failed"));
		if (!assigned && phase !== "noOffers") {
			return;
		}
		this.decided.add(taskId);
		const search = this.searches.get(taskId) ?? 1;
		this.searches.delete(taskId);
		this.hooks.onOutcome(
			assigned ? { assigned: true, search } : { assigned: false },
		);
	}

	private taskOf(taskId: string): CoordinatorTask {
		return (
			this.tasks.get(taskId) ?? { taskId, dispatchedZones: [], offers: [] }
		);
	}

	private update(task: CoordinatorTask): void {
		this.tasks.set(task.taskId, task);
		// Over the cap, the oldest task that has ended goes (a Map keeps the order its keys were
		// first set in). A task still running stays, with the taxis that offered, until its end
		// has been seen: its taxi is freed by that end. There are never more running tasks than
		// riders, so the view is over its cap only while none of its tasks has ended
		if (this.tasks.size > MAX_TASKS) {
			for (const [taskId, { phase }] of this.tasks) {
				if (phase !== undefined && isEndPhase(phase)) {
					this.tasks.delete(taskId);
					this.offered.delete(taskId);
					this.decided.delete(taskId);
					break;
				}
			}
		}
		this.hooks.onTask(task);
	}

	private freeIfOffered(agent: string): void {
		if (this.statuses.get(agent) === "offered") {
			this.setStatus(agent, "idle");
		}
	}

	private setStatus(did: string, status: TaxiStatus): void {
		if (this.statuses.get(did) === status) {
			return;
		}
		this.statuses.set(did, status);
		this.hooks.onTaxiStatus(did, status);
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// What offerOf reads of an answer
type OfferAnswer = {
	decision: string;
	declineReason?: string;
	payload?: unknown;
};

// An offer record as an answer
function offerOf(agent: string, record: unknown): TaskOffer | undefined {
	const offer = hivemind.agent.offer.main.safeParse(record);
	return offer.success ? answerOf(agent, offer.value) : undefined;
}

// An answer: the decision, and for a ride accept its pickup time and price
function answerOf(
	agent: string,
	{ decision, declineReason, payload }: OfferAnswer,
): TaskOffer {
	if (decision !== "accept") {
		return {
			agent,
			decision: "decline",
			...(declineReason === undefined ? {} : { declineReason }),
		};
	}
	const terms = hivemind.mobility.ride.offer.safeParse(payload);
	return {
		agent,
		decision: "accept",
		...(terms.success
			? {
					pickupEtaSeconds: terms.value.pickupEtaSeconds,
					priceMinor: terms.value.price.amountMinor,
					currency: terms.value.price.currency,
				}
			: {}),
	};
}

// The taxis a call for offers names (dispatch#candidates, ADR-017); undefined for one that names
// none in particular
function candidatesOf(record: unknown): string[] | undefined {
	const candidates = (record as { candidates?: unknown } | undefined)
		?.candidates;
	return Array.isArray(candidates) &&
		candidates.every((did) => typeof did === "string")
		? candidates
		: undefined;
}
