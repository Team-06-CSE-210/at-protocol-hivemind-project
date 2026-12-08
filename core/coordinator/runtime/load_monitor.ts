import type { RefinementProfile } from "../../protocol/interfaces/internal/task_type_module.js";
import type { Nsid } from "../../protocol/interfaces/internal/types.js";
import type { Clock } from "../library/clock.js";

// The load two-step offers put on the agents (ADR-013): how many precise offers the coordinator
// asked for in the last minute, per task type, against the budget of that task type. Generic on
// purpose: what one precise offer costs is the task type's business (TaskTypeModule.refinement);
// for a ride it is one road route request, so the budget keeps the taxis below their route
// service's rate limit however many riders request at once.
//
// The more tasks collect at once, the fewer agents each may ask: the budget left is shared
// between them. Once it is spent, tasks are ranked on their quick offers alone until the minute
// has moved on. A shortlist is reserved as it is sized, so tasks that size theirs at the same time
// cannot overspend the budget together. The count lives in memory: after a restart the task
// runner counts again what its open tasks asked for.
// Used by: runtime/task_runner.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The window budgets count over: they are per minute
const WINDOW_MS = 60_000;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Load monitor
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export class LoadMonitor {
	// Per task type: when precise offers were asked for, and how many each time
	private readonly asked = new Map<Nsid, { at: number; count: number }[]>();

	// budgets: a deployment's own budgets per minute, by task type; others take the profile's
	constructor(
		private readonly clock: Clock,
		private readonly budgets: Readonly<Record<string, number>> = {},
	) {}

	// Agents to ask for precise offers on one task now: the budget left in the last minute, shared
	// by the tasks of the type that wait for the decision (at least this one), at most the
	// profile's maxShortlist. 0 once the budget is spent
	shortlistSize(
		taskType: Nsid,
		profile: RefinementProfile,
		tasksWaiting: number,
	): number {
		const left =
			this.budgetOf(taskType, profile) - this.askedInWindow(taskType);
		return Math.max(
			0,
			Math.min(
				profile.maxShortlist,
				Math.floor(left / Math.max(1, tasksWaiting)),
			),
		);
	}

	// What is left of a budget per minute after what was asked for in the last minute; negative
	// once overspent. Used for any count, e.g. the agents pre-filtered dispatches name (ADR-017)
	budgetLeft(taskType: Nsid, budgetPerMinute: number): number {
		return budgetPerMinute - this.askedInWindow(taskType);
	}

	// The coordinator asked this many agents for precise offers, now or at the given time (a
	// restart counts what the stored tasks asked for)
	record(taskType: Nsid, count: number, at: Date = this.clock.now()): void {
		this.entry(taskType, count, at);
	}

	// Take a shortlist's precise offers from the budget at once, before the agents are picked;
	// settle with how many were asked in the end, and the rest goes back. Tasks that size their
	// shortlists meanwhile see the budget as taken
	reserve(taskType: Nsid, count: number): (asked: number) => void {
		const reserved = this.entry(taskType, count, this.clock.now());
		return (asked) => {
			if (reserved !== undefined) {
				reserved.count = Math.max(0, Math.min(reserved.count, asked));
			}
		};
	}

	// Precise offers asked for in the last minute
	askedInWindow(taskType: Nsid): number {
		const since = this.clock.now().getTime() - WINDOW_MS;
		const entries = (this.asked.get(taskType) ?? []).filter(
			({ at }) => at > since,
		);
		this.asked.set(taskType, entries);
		return entries.reduce((sum, { count }) => sum + count, 0);
	}

	private budgetOf(taskType: Nsid, profile: RefinementProfile): number {
		return this.budgets[taskType] ?? profile.budgetPerMinute;
	}

	// A count of precise offers asked for; none for a count of 0
	private entry(
		taskType: Nsid,
		count: number,
		at: Date,
	): { at: number; count: number } | undefined {
		if (count <= 0) {
			return undefined;
		}
		const entry = { at: at.getTime(), count };
		const entries = this.asked.get(taskType) ?? [];
		entries.push(entry);
		this.asked.set(taskType, entries);
		return entry;
	}
}
