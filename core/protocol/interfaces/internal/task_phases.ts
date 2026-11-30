/*
 * The phases of coordinator.taskState (core/protocol/interfaces/external/task_lifecycle.md), and
 * which of them end a task. Kept here once, so the coordinator, the SDK and the demo agree on when
 * nobody writes to a task space any more.
 *
 * Used by: core/coordinator (task runner, stores, protocol observer), hivemind_sdk (requester and
 * agent), demo/autonomous_taxi/run_demo.ts
 */

/** The knownValues of coordinator.taskState#phase. */
export type TaskPhase =
	| "collecting"
	| "awaitingSelection"
	| "assigned"
	| "completed"
	| "failed"
	| "cancelled"
	| "noCoverage"
	| "noOffers"
	| "expired";

/** Once a task reaches one of these, nobody writes to its space any more. */
export const END_PHASES: ReadonlySet<string> = new Set<TaskPhase>([
	"completed",
	"failed",
	"cancelled",
	"noCoverage",
	"noOffers",
	"expired",
]);

/** Whether a phase, as read from a record, ends its task; unknown phases do not. */
export function isEndPhase(phase: string): boolean {
	return END_PHASES.has(phase);
}
