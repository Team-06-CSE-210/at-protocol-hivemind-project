import * as hivemind from "../../protocol/generated/com/hivemind-network.js";
import type { ProtocolPlace } from "../../protocol/interfaces/internal/protocol_log.js";
import type {
	Nsid,
	SpaceRef,
	TaskId,
} from "../../protocol/interfaces/internal/types.js";
import {
	parseSpaceRef,
	SPACE_TYPES,
} from "../../protocol/protocol_config/space_definition.js";

// What the protocol observer reads from a record: where it lives, which task it belongs to, when
// its author says it was written, whether it matches its lexicon, and who may write it there
// (task_lifecycle.md, Rules readers enforce; policy_types/).
// Used by: runtime/protocol_observer.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const REQUEST = hivemind.requester.request.$nsid;
const SELECTION = hivemind.requester.selection.$nsid;
const OFFER = hivemind.agent.offer.$nsid;
const PROGRESS = hivemind.agent.progress.$nsid;
const PROFILE = hivemind.agent.profile.$nsid;
const DISPATCH = hivemind.coordinator.dispatch.$nsid;
const TASK_STATE = hivemind.coordinator.taskState.$nsid;
const ASSIGNMENT = hivemind.coordinator.assignment.$nsid;
const FEED_DECLARATION = hivemind.feed.declaration.$nsid;
const STATUS = hivemind.agent.status.$nsid;

// The lexicon of every collection the protocol writes
const SCHEMAS: Readonly<
	Record<string, { safeParse(record: unknown): { success: boolean } }>
> = {
	[REQUEST]: hivemind.requester.request.main,
	[SELECTION]: hivemind.requester.selection.main,
	[OFFER]: hivemind.agent.offer.main,
	[PROGRESS]: hivemind.agent.progress.main,
	[PROFILE]: hivemind.agent.profile.main,
	[DISPATCH]: hivemind.coordinator.dispatch.main,
	[TASK_STATE]: hivemind.coordinator.taskState.main,
	[ASSIGNMENT]: hivemind.coordinator.assignment.main,
	[FEED_DECLARATION]: hivemind.feed.declaration.main,
	[STATUS]: hivemind.agent.status.main,
};

// Who writes each collection in each place. Records of other collections do not belong there.
export type Writer = "coordinator" | "requester" | "assignedAgent" | "anyone";

const WRITERS: Readonly<
	Record<ProtocolPlace, Readonly<Record<string, Writer>>>
> = {
	public: { [PROFILE]: "anyone", [FEED_DECLARATION]: "anyone" },
	// The request intake's access check admits active requesters; the offer intake's, agents
	requestIntake: { [REQUEST]: "anyone" },
	offerIntake: { [OFFER]: "anyone", [STATUS]: "anyone" },
	feed: { [DISPATCH]: "coordinator" },
	task: {
		[TASK_STATE]: "coordinator",
		[ASSIGNMENT]: "coordinator",
		[SELECTION]: "requester",
		[PROGRESS]: "assignedAgent",
	},
};

// The author's own timestamp, by the field each record type uses
const TIME_FIELDS = ["createdAt", "updatedAt", "issuedAt"] as const;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Reading records
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The place of a space by its space type; no space: a public record
export function placeOf(space: SpaceRef | undefined): ProtocolPlace {
	if (space === undefined) {
		return "public";
	}
	switch (parseSpaceRef(space).spaceType) {
		case SPACE_TYPES.requestIntake:
			return "requestIntake";
		case SPACE_TYPES.offerIntake:
			return "offerIntake";
		case SPACE_TYPES.feed:
			return "feed";
		default:
			return "task";
	}
}

// The task a record belongs to: named in requests and offers, the record key of a dispatch, the
// space key of a task space
export function taskIdOf(
	place: ProtocolPlace,
	space: SpaceRef | undefined,
	rkey: string,
	record: unknown,
): TaskId | undefined {
	if (place === "requestIntake" || place === "offerIntake") {
		const taskId = (record as { taskId?: unknown } | undefined)?.taskId;
		return typeof taskId === "string" ? (taskId as TaskId) : undefined;
	}
	if (place === "feed") {
		return rkey as TaskId;
	}
	if (place === "task" && space !== undefined) {
		return parseSpaceRef(space).spaceKey as TaskId;
	}
	return undefined;
}

// When the author says it wrote the record (on its own clock), if the record says so
export function writtenAtOf(record: unknown): string | undefined {
	if (typeof record !== "object" || record === null) {
		return undefined;
	}
	for (const field of TIME_FIELDS) {
		const value = (record as Record<string, unknown>)[field];
		if (typeof value === "string") {
			return value;
		}
	}
	return undefined;
}

// A record of a collection the protocol writes, checked with its lexicon; others pass
export function matchesLexicon(collection: Nsid, record: unknown): boolean {
	const schema = SCHEMAS[collection];
	return schema === undefined || schema.safeParse(record).success;
}

// Who may write a collection in a place; undefined: the collection does not belong there
export function writerOf(
	place: ProtocolPlace,
	collection: Nsid,
): Writer | undefined {
	return WRITERS[place][collection];
}
