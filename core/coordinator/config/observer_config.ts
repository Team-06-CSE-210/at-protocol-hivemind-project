// How the protocol observer follows the coordinator's spaces and what it logs.
// Used by: runtime/protocol_observer.ts, main.ts

export interface ObserverConfig {
	// File main() appends the protocol log to, as JSON lines; none: main() runs no observer
	readonly logFile?: string;
	// Log the records themselves. Requests and assignments carry exact pickups and dropoffs
	// (personal data), so only the demo turns this on.
	readonly includeRecords: boolean;
	// Wait between attempts to follow a space the coordinator has not created yet
	readonly spaceRetryMs: number;
	// Stop trying to follow a task space or feed space that never appears (e.g. an invalid
	// request, for which the coordinator opens no task)
	readonly spaceTimeoutMs: number;
	// Time records of another space get before a cross-space rule counts as broken: a dispatch
	// closed, or an agent's previous task ended. Spaces sync separately, so their records arrive in
	// any order; with PdsGateway each space is polled every 2 s (runtime_config.ts).
	readonly crossSpaceGraceMs: number;
	// Keep following a task space this long after its end phase, to see records written late
	readonly afterEndFollowMs: number;
	// Follow the offer intake, to log every answer (the default). Each answer is then read once
	// more than the coordinator reads it; the demo's runner with a crowd of riders turns it off,
	// and its page takes a ride's offers from the options in the task state
	readonly followOfferIntake?: boolean;
	// Follow the tasks only of requests written at or after this time (ms since 1970); none: of
	// every request still in the intake. The demo's runner sets its own start: requests stay in
	// the intake after their rides, thousands after a busy run, and following the task space of
	// each at once, with a retry every spaceRetryMs, floods the PDS before the demo is set up
	readonly tasksSince?: number;
}

export const DEFAULT_OBSERVER_CONFIG: ObserverConfig = {
	includeRecords: false,
	spaceRetryMs: 250,
	spaceTimeoutMs: 60_000,
	crossSpaceGraceMs: 10_000,
	afterEndFollowMs: 10_000,
};
