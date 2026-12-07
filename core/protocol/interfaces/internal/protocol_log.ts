import type { Datetime, Did, Nsid, SpaceRef, TaskId } from "./types.js";

/*
 * The protocol log: what a protocol observer reports while it follows the coordinator's spaces.
 * Every record it sees, when each task reached its next step, and every record that breaks a rule
 * of the protocol (core/protocol/interfaces/external/task_lifecycle.md). One entry per line in a
 * JSON-lines file, so the log can be measured and searched afterwards.
 *
 * Implemented by: core/coordinator/runtime/protocol_observer.ts
 * Used by: core/coordinator/main.ts (log file), demo/autonomous_taxi (map and terminal)
 */

/** Where a record lives: a public repo (firehose) or one of the coordinator's spaces. */
export type ProtocolPlace =
	| "public"
	| "requestIntake"
	| "offerIntake"
	| "feed"
	| "task";

/** A record written, changed or deleted, as the observer received it. */
export interface ObservedRecord {
	type: "record";
	/** When the observer received it, on the observer's clock. */
	observedAt: Datetime;
	place: ProtocolPlace;
	/** The space, for a record in a space. */
	space?: SpaceRef;
	action: "create" | "update" | "delete";
	author: Did;
	collection: Nsid;
	rkey: string;
	/** The task it belongs to, if any. */
	taskId?: TaskId;
	/** The author's own time for the record (createdAt, updatedAt or issuedAt), on the author's clock. */
	writtenAt?: Datetime;
	/** The record itself, only when the observer is set to log records: requests carry personal data. */
	record?: unknown;
}

/** The steps a task goes through, in order; a task can end without reaching all of them. */
export type TaskMilestone =
	| "requested"
	| "dispatched"
	| "firstAnswer"
	| "collected"
	| "assigned"
	| "ended";

/** A task reached a step. Durations are measured on the observer's clock from the request. */
export interface TaskTiming {
	type: "timing";
	observedAt: Datetime;
	taskId: TaskId;
	milestone: TaskMilestone;
	/** Milliseconds since the observer received the task's request. */
	sinceRequestMs: number;
	/** The phase the task left collecting for (collected), or ended in (ended). */
	phase?: string;
}

/** The rules the observer checks; each names a rule of task_lifecycle.md or an ADR. */
export type AnomalyRule =
	| "invalidRecord"
	| "wrongWriter"
	| "afterEnd"
	| "lateOffer"
	| "agentBusy"
	| "dispatchLeftOpen"
	| "wrongWinner";

/** A record that breaks a rule. Not every anomaly is a bug: a late offer can be an agent's slow clock. */
export interface ProtocolAnomaly {
	type: "anomaly";
	observedAt: Datetime;
	rule: AnomalyRule;
	detail: string;
	author?: Did;
	taskId?: TaskId;
}

export type ProtocolLogEntry = ObservedRecord | TaskTiming | ProtocolAnomaly;
