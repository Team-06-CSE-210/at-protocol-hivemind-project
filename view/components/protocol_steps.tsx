import { useEffect, useRef } from "react";
import type { ListedStep } from "../library/demo_state";

// The protocol steps, newest last: every record written and call made, when the task reached its
// next step (timing), and every record that breaks a rule (anomaly), from the coordinator's
// protocol log. Only the demo sees all of this: the observer reads every space with the
// coordinator's account; no participant can.
// Used by: components/demo_view.tsx

// Time of day of a step, to the second
const TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
});

export default function ProtocolSteps({ steps }: { steps: ListedStep[] }) {
	const listRef = useRef<HTMLOListElement>(null);
	const latest = steps.at(-1);

	// Keep the newest step in view
	useEffect(() => {
		if (latest !== undefined) {
			listRef.current?.lastElementChild?.scrollIntoView({ block: "nearest" });
		}
	}, [latest]);

	if (steps.length === 0) {
		return <p className="panel-note">No protocol steps yet.</p>;
	}
	return (
		<ol ref={listRef} className="protocol-steps">
			{steps.map((step) => (
				<li key={step.key} className={`step-${step.kind}`}>
					<time dateTime={step.at}>
						{TIME_FORMAT.format(new Date(step.at))}
					</time>
					<span className="step-place">{step.place ?? step.kind}</span>
					<span>
						{step.actor !== undefined && <strong>{step.actor} </strong>}
						{step.summary}
					</span>
				</li>
			))}
		</ol>
	);
}
