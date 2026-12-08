import * as hivemind from "../../core/protocol/generated/com/hivemind-network.js";
import type {
	ObservedRecord,
	ProtocolLogEntry,
	ProtocolPlace,
	TaskMilestone,
} from "../../core/protocol/interfaces/internal/protocol_log.js";
import type { ProtocolStep, StepCategory, StepPlace } from "./demo_events.js";

// The coordinator's protocol log (core/coordinator/runtime/protocol_observer.ts) in words, for the
// map and the terminal. Ride-specific: it reads ride requests and offers to say how many
// passengers, how far away and at what price. The observer must log records (includeRecords).
// Used by: run_demo.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const FEED_DECLARATION = hivemind.feed.declaration.$nsid;
const PROFILE = hivemind.agent.profile.$nsid;
const REQUEST = hivemind.requester.request.$nsid;
const SELECTION = hivemind.requester.selection.$nsid;
const OFFER = hivemind.agent.offer.$nsid;
const PROGRESS = hivemind.agent.progress.$nsid;
const DISPATCH = hivemind.coordinator.dispatch.$nsid;
const TASK_STATE = hivemind.coordinator.taskState.$nsid;
const ASSIGNMENT = hivemind.coordinator.assignment.$nsid;

// Ride offers carry seconds and minor units (mobility/ride.json); the steps show minutes and money
const SECONDS_PER_MINUTE = 60;
const MINOR_UNITS_PER_UNIT = 100;

const PLACE_NAMES: Record<ProtocolPlace, StepPlace> = {
	public: "public record",
	requestIntake: "request intake",
	offerIntake: "offer intake",
	feed: "feed space",
	task: "task space",
};

const MILESTONE_NAMES: Record<TaskMilestone, string> = {
	requested: "request received",
	dispatched: "call for offers posted",
	firstAnswer: "first answer",
	collected: "collection over",
	assigned: "assigned",
	ended: "task ended",
};

// Who writes each collection, for the page's filters; any other collection is onboarding
const CATEGORIES: Record<string, StepCategory> = {
	[FEED_DECLARATION]: "setup",
	[PROFILE]: "setup",
	[REQUEST]: "rider",
	[SELECTION]: "rider",
	[DISPATCH]: "coordinator",
	[TASK_STATE]: "coordinator",
	[ASSIGNMENT]: "coordinator",
	[OFFER]: "taxi",
	[PROGRESS]: "taxi",
};

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Steps
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A step before the runner numbers it
export type StepDraft = Omit<ProtocolStep, "id">;

// The coordinator writes a task's state again whenever it publishes the task, also when the
// state stays the same (when it asks for precise offers, say). Such a write says nothing new and
// is no step of its own. Remembers the last state of the newest tasks
export class RepeatedStates {
	private readonly last = new Map<string, string>();

	constructor(private readonly maxTasks = 10_000) {}

	// Whether the entry writes the state its task already had
	repeats(entry: ProtocolLogEntry): boolean {
		if (
			entry.type !== "record" ||
			entry.collection !== TASK_STATE ||
			entry.action === "delete" ||
			entry.record === undefined
		) {
			return false;
		}
		const key = `${entry.space ?? ""} ${entry.rkey}`;
		const value = JSON.stringify(entry.record);
		const repeated = this.last.get(key) === value;
		// Newest last, so the first is the one to forget
		this.last.delete(key);
		this.last.set(key, value);
		if (this.last.size > this.maxTasks) {
			const [oldest] = this.last.keys();
			this.last.delete(oldest);
		}
		return repeated;
	}
}

// Names for the steps: an account by DID, a zone by the feed space it is dispatched into
export interface StepNames {
	nameOf(did: string): string;
	zoneNameOf(space: string): string | undefined;
}

// One entry as a step; undefined for a record not worth a line (e.g. a profile published again)
export function stepOf(
	entry: ProtocolLogEntry,
	names: StepNames,
): StepDraft | undefined {
	const at = entry.observedAt;
	const taskId = entry.taskId === undefined ? {} : { taskId: entry.taskId };
	if (entry.type === "timing") {
		const phase = entry.phase === undefined ? "" : ` (${entry.phase})`;
		return {
			at,
			kind: "timing",
			category: "timing",
			summary: `${MILESTONE_NAMES[entry.milestone]}${phase} after ${entry.sinceRequestMs} ms`,
			...taskId,
			logEntry: entry,
		};
	}
	if (entry.type === "anomaly") {
		return {
			at,
			kind: "anomaly",
			category: "anomaly",
			...(entry.author === undefined
				? {}
				: { actor: names.nameOf(entry.author) }),
			summary: `${entry.rule}: ${entry.detail}`,
			...taskId,
			logEntry: entry,
		};
	}
	const summary = describeRecord(entry, names);
	if (summary === undefined) {
		return undefined;
	}
	const { action, author, collection, rkey, space, record } = entry;
	return {
		at,
		kind: "record",
		category: CATEGORIES[collection] ?? "setup",
		place: PLACE_NAMES[entry.place],
		actor: names.nameOf(author),
		summary,
		...taskId,
		record: {
			collection,
			action,
			author,
			rkey,
			...(space === undefined ? {} : { space }),
			...(record === undefined ? {} : { value: record }),
		},
		logEntry: entry,
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// What a record says, by collection
function describeRecord(
	{ action, collection, record, space }: ObservedRecord,
	names: StepNames,
): string | undefined {
	const zone = space === undefined ? undefined : names.zoneNameOf(space);
	if (action === "delete") {
		if (collection === DISPATCH) {
			return `closed the call for offers in ${zone ?? "a zone"}`;
		}
		if (collection === REQUEST) {
			return "deleted its request (cancels the task)";
		}
		return collection === OFFER
			? "withdrew its offer"
			: `deleted ${collection}`;
	}
	switch (collection) {
		case FEED_DECLARATION: {
			const declaration = hivemind.feed.declaration.main.safeParse(record);
			if (!declaration.success) {
				return "declared a zone";
			}
			const { displayName, answerWindowMs } = declaration.value;
			// The demo page changes a zone's answer window by declaring it again
			return action === "update"
				? `declared the zone "${displayName}" again: answer window ${answerWindowMs / 1000} s`
				: `declared the zone "${displayName}"`;
		}
		case PROFILE:
			// HivemindAgent.start() publishes the profile again: an update
			return action === "update" ? undefined : "published its agent profile";
		case REQUEST:
			return describeRequest(record);
		case DISPATCH: {
			// Two-step offers (ADR-013): the dispatch is written again with the agents asked; once
			// the task is assigned, again with the winner, which closes it (ADR-018). It still names
			// the agents asked then, so the winner comes first
			const dispatch = hivemind.coordinator.dispatch.main.safeParse(record);
			if (dispatch.success && dispatch.value.assignedAgent !== undefined) {
				return `closed the call for offers in ${zone ?? "a zone"}: assigned to ${names.nameOf(dispatch.value.assignedAgent)}`;
			}
			const asked = dispatch.success
				? dispatch.value.refine?.agents
				: undefined;
			if (asked !== undefined) {
				return `asked ${asked.map((agent) => names.nameOf(agent)).join(", ")} for a precise offer in ${zone ?? "a zone"}`;
			}
			return `called for offers in ${zone ?? "a zone"}, with the pickup coarsened`;
		}
		case OFFER:
			return describeOffer(record);
		case TASK_STATE: {
			const state = hivemind.coordinator.taskState.main.safeParse(record);
			if (!state.success) {
				return "wrote the task state";
			}
			const { phase, options, assignedAgent } = state.value;
			if (phase === "awaitingSelection") {
				return `ranked ${options?.length ?? 0} options for the rider to choose`;
			}
			if (phase === "assigned" && assignedAgent !== undefined) {
				return `set the task to assigned (${names.nameOf(assignedAgent)})`;
			}
			return `set the task to ${phase}`;
		}
		case ASSIGNMENT: {
			const assignment = hivemind.coordinator.assignment.main.safeParse(record);
			return assignment.success
				? `signed the assignment for ${names.nameOf(assignment.value.agent)}`
				: "wrote the assignment";
		}
		case SELECTION:
			return "selected an option";
		case PROGRESS: {
			const progress = hivemind.agent.progress.main.safeParse(record);
			return `reported ${progress.success ? progress.value.status : "progress"}`;
		}
		default:
			return `wrote ${collection}`;
	}
}

// A ride request: how many passengers, which selection mode
function describeRequest(record: unknown): string {
	const request = hivemind.requester.request.main.safeParse(record);
	if (!request.success) {
		return "wrote a request";
	}
	const ride = hivemind.mobility.ride.request.safeParse(request.value.payload);
	const what = ride.success
		? `a ride for ${ride.value.passengers} passengers`
		: "a request";
	return `wrote ${what} (${request.value.selectionMode ?? "auto"} mode)`;
}

// An answer: an accept with its pickup time and price, or a decline with its reason
function describeOffer(record: unknown): string {
	const offer = hivemind.agent.offer.main.safeParse(record);
	if (!offer.success) {
		return "answered";
	}
	const { decision, declineReason, payload, precision } = offer.value;
	if (decision !== "accept") {
		return `declined (${declineReason ?? "no reason"})`;
	}
	// Two-step offers: a quick estimate first, a precise offer when asked
	const kind = precision === "quick" ? "a quick estimate" : "an offer";
	const terms = hivemind.mobility.ride.offer.safeParse(payload);
	if (!terms.success) {
		return `sent ${kind}`;
	}
	const { pickupEtaSeconds, price } = terms.value;
	const minutes = Math.round(pickupEtaSeconds / SECONDS_PER_MINUTE);
	const amount = (price.amountMinor / MINOR_UNITS_PER_UNIT).toFixed(2);
	return `sent ${kind}: pickup in ${minutes} min, ${amount} ${price.currency}`;
}
