import type { MonitorStep, RequestMonitorView } from "./demo_events.js";

// How the network's requests go, counted per assignment round (ADR-012) for the page's Info tab:
// how many were assigned, after which search (ADR-017: the first batch of taxis asked, or a
// widened one), and how many ended with no taxi found. Every request of this run counts, the
// crowd's and each person's. Read from the coordinator's protocol log (coordinator_view.ts); the
// coordinator itself is not asked and does nothing for it.
// Used by: run_demo.ts

// Part of DemoConfig (config/demo_config.ts, monitor)
export interface MonitorConfig {
	// Steps (assignment rounds) kept for the page, the newest
	readonly steps: number;
	// Searches told apart; an assignment after a later one counts as the last
	readonly searches: number;
	// A step's length where the coordinator runs no assignment rounds, in real milliseconds
	readonly stepMs: number;
	// The page hears of new outcomes at most this often, in real milliseconds
	readonly sendDelayMs: number;
}

// How a request was decided: assigned after its search number `search` (from 1), or ended with no
// taxi found (noOffers)
export type RequestOutcome =
	| { assigned: true; search: number }
	| { assigned: false };

export class RequestMonitor {
	// The newest steps, oldest first; the last one is the round under way
	private steps: MonitorStep[] = [];
	// Every outcome since the start
	private readonly totals: MonitorStep;
	// The round under way: its number since 1970 at its length
	private current?: { index: number; stepMs: number };

	// Keep the settings
	constructor(private readonly config: MonitorConfig) {
		this.totals = emptyStep(config.searches);
	}

	// One more request decided at `at` (real milliseconds since 1970), in rounds of stepMs
	note(outcome: RequestOutcome, at: number, stepMs: number): void {
		this.advance(at, stepMs);
		for (const step of [this.steps[this.steps.length - 1], this.totals]) {
			if (step === undefined) {
				continue;
			}
			if (outcome.assigned) {
				// Searches count from 1; one past the last told apart counts as the last
				const search = Math.min(
					Math.max(1, Math.floor(outcome.search)),
					this.config.searches,
				);
				step.assignedBySearch[search - 1] =
					(step.assignedBySearch[search - 1] ?? 0) + 1;
			} else {
				step.unassigned++;
			}
		}
	}

	// The steps up to the round under way at `at`, for the page
	view(at: number, stepMs: number): RequestMonitorView {
		this.advance(at, stepMs);
		return {
			stepMs,
			steps: this.steps.map(copyOf),
			totals: copyOf(this.totals),
		};
	}

	// Bring the steps up to the round `at` lies in: one step per round since the last, also for
	// rounds in which nothing was decided. Rounds run at the multiples of their length since 1970,
	// so the time alone says which round it is. A new length (the speed changed) starts a new step
	private advance(at: number, stepMs: number): void {
		const index = Math.floor(at / stepMs);
		const { current } = this;
		const missed =
			current === undefined || current.stepMs !== stepMs
				? 1
				: Math.min(index - current.index, this.config.steps);
		// A clock that went back adds no step
		if (missed <= 0) {
			return;
		}
		for (let step = 0; step < missed; step++) {
			this.steps.push(emptyStep(this.config.searches));
		}
		this.steps = this.steps.slice(-this.config.steps);
		this.current = { index, stepMs };
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

function emptyStep(searches: number): MonitorStep {
	return {
		assignedBySearch: new Array<number>(searches).fill(0),
		unassigned: 0,
	};
}

function copyOf(step: MonitorStep): MonitorStep {
	return {
		assignedBySearch: [...step.assignedBySearch],
		unassigned: step.unassigned,
	};
}
