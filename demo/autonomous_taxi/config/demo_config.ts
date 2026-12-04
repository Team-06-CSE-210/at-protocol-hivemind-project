// Settings of the demo runner (run_demo.ts) that are not part of the scenario: where the map
// follows the demo, and how much history a map that connects late receives.
// Used by: run_demo.ts

export interface DemoConfig {
	// Port of the event stream the map follows; the view's NEXT_PUBLIC_DEMO_EVENTS_URL must match
	readonly eventsPort: number;
	// Path of the event stream; every other path answers 404
	readonly eventsPath: string;
	// Protocol steps a map that connects late receives in its first snapshot
	readonly maxStepsInSnapshot: number;
	// Wait before a choose-mode rider picks the best option, so the options stay visible
	readonly selectionDelayMs: number;
	// Wait between a taxi's looks at the task space of a task it accepted (AssignmentConfig);
	// short, so the winner starts soon on the in-memory network
	readonly accessRetryMs: number;
	// Wait between the protocol observer's attempts to follow a task space the coordinator has
	// not created yet; short, so the observer's timings stay close on the in-memory network
	readonly observerRetryMs: number;
	// On a PDS (--network): how often the participants and the observer check the spaces they
	// follow for new records (PdsGateway polls; the coordinator has its own interval)
	readonly pdsPollIntervalMs: number;
	// On a PDS: wait between attempts at a space that refuses for now (a feed space being
	// created, a task space before the assignment), for taxis and observer alike
	readonly networkRetryMs: number;
	// The observer reads the spaces on its own schedule, so its log can trail the rider; the
	// ride's report waits this long at most for the observer to log the ride's end
	readonly observedEndWaitMs: number;
	// File the demo appends the protocol log to as JSON lines (npm run demo -- --log <file>
	// overrides it); none: the log is only shown
	readonly protocolLogFile?: string;
}

export const DEFAULT_DEMO_CONFIG: DemoConfig = {
	eventsPort: 8787,
	eventsPath: "/events",
	maxStepsInSnapshot: 200,
	selectionDelayMs: 2_000,
	accessRetryMs: 250,
	observerRetryMs: 10,
	pdsPollIntervalMs: 500,
	networkRetryMs: 500,
	observedEndWaitMs: 10_000,
};
