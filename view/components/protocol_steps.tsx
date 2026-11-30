import { useEffect, useRef } from "react";
import type { ListedStep } from "../library/demo_state";

// Every record written and every call made on the protocol, newest last, as the demo runner's
// ProtocolObserver describes them. Only the demo sees all of this: it follows the coordinator's
// spaces with the coordinator's account; no participant can.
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
				<li key={step.key}>
					<time dateTime={step.at}>
						{TIME_FORMAT.format(new Date(step.at))}
					</time>
					<span className="step-place">{step.place}</span>
					<span>
						<strong>{step.actor}</strong> {step.summary}
					</span>
				</li>
			))}
		</ol>
	);
}
