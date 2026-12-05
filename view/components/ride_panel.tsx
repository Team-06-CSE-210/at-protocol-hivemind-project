import type { Ride, TaskPhase } from "../../demo/autonomous_taxi/demo_events";

// The ride as the rider's app sees it: only what the requester's task handle reads from the task
// space (phase, ranked options, assigned taxi, its latest progress), or why the app did not
// request it.
// Used by: components/demo_view.tsx

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

type RideStep =
	| "collecting"
	| "awaitingSelection"
	| "assigned"
	| "onBoard"
	| "completed";

// The steps a ride goes through, as the first demo's rider app showed them; choose mode only
// adds the selection
const RIDE_STEPS: { step: RideStep; label: string; chooseOnly?: boolean }[] = [
	{ step: "collecting", label: "Collecting offers" },
	{ step: "awaitingSelection", label: "Choose a taxi", chooseOnly: true },
	{ step: "assigned", label: "Taxi on the way" },
	{ step: "onBoard", label: "On board" },
	{ step: "completed", label: "Arrived" },
];

// agent.progress statuses the taxi reports (TaxiBehavior), in words
const PROGRESS_LABEL: Record<string, string> = {
	accepted: "accepted the ride",
	enRoute: "is on the way to the pickup",
	arrived: "is at the pickup",
	inProgress: "is driving to the destination",
	completed: "has arrived",
	failed: "could not finish the ride",
};

// Why a ride ended without arriving (task_lifecycle.md, End phases)
const OUTCOME: Partial<Record<TaskPhase, string>> = {
	noCoverage: "No zone covers the pickup.",
	noOffers: "No free taxi offered to take the ride.",
	expired: "The rider did not choose a taxi in time.",
	cancelled: "The ride was cancelled.",
	failed: "The ride failed.",
};

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Panel
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

interface RidePanelProps {
	ride?: Ride;
	// Why the rider's app did not request the ride, if it did not (no road near a stop)
	refusal?: string;
	// Display name of a taxi by DID
	nameOf(did: string): string;
}

export default function RidePanel({ ride, refusal, nameOf }: RidePanelProps) {
	if (ride === undefined && refusal !== undefined) {
		return <p className="ride-outcome">{refusal}</p>;
	}
	if (ride === undefined) {
		return (
			<p className="panel-note">
				The ride starts when the map connects to the demo runner.
			</p>
		);
	}
	const current = currentStep(ride);
	const steps = RIDE_STEPS.filter(
		({ chooseOnly }) => !chooseOnly || ride.selectionMode === "choose",
	);
	const currentIndex = steps.findIndex(({ step }) => step === current);
	const outcome = ride.phase === undefined ? undefined : OUTCOME[ride.phase];

	return (
		<div className="ride-panel">
			<ol className="ride-steps" aria-label="Ride progress">
				{steps.map(({ step, label }, index) => (
					<li
						key={step}
						className={
							index < currentIndex
								? "is-done"
								: index === currentIndex
									? "is-current"
									: undefined
						}
					>
						{label}
					</li>
				))}
			</ol>

			{outcome !== undefined && <p className="ride-outcome">{outcome}</p>}

			{ride.phase === "awaitingSelection" && ride.options.length > 0 && (
				<ul className="ride-options" aria-label="Ranked options">
					{ride.options.map(({ agent, score }) => (
						<li key={agent}>
							<span>{nameOf(agent)}</span>
							<span className="ride-score">score {score}</span>
						</li>
					))}
				</ul>
			)}

			{ride.assignedAgent !== undefined && (
				<p>
					<strong>{nameOf(ride.assignedAgent)}</strong>{" "}
					{ride.progress === undefined
						? "was assigned the ride."
						: (PROGRESS_LABEL[ride.progress] ?? ride.progress)}
				</p>
			)}
		</div>
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The step to highlight: the phase, refined by the taxi's progress once it is assigned
function currentStep({ phase, progress }: Ride): RideStep | undefined {
	if (phase === "completed") {
		return "completed";
	}
	if (phase === "assigned") {
		return progress === "arrived" || progress === "inProgress"
			? "onBoard"
			: "assigned";
	}
	if (phase === undefined || phase === "collecting") {
		return "collecting";
	}
	return phase === "awaitingSelection" ? "awaitingSelection" : undefined;
}
