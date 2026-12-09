import type { ProtocolStep } from "../../demo/autonomous_taxi/demo_events";
import type { DemoState } from "../library/demo_state";
import { MESSAGE_TYPES, NSID_PREFIX } from "../library/message_types";

// The message information in the Info tab (the Messages tab before): every record type a ride
// writes, in the order a ride writes them: who writes it, where it lives and who can read it
// there, with the latest one of this run as JSON. Then, set apart, why the protocol is built this
// way: each party learns only what it needs.
// Used by: components/info_tab.tsx

export default function MessagesTab({ state }: { state: DemoState }) {
	// The latest step of each collection that carries its record, and how many were seen
	const latest = new Map<string, ProtocolStep>();
	const counts = new Map<string, number>();
	for (const step of state.steps) {
		const collection = step.record?.collection;
		if (collection === undefined) {
			continue;
		}
		counts.set(collection, (counts.get(collection) ?? 0) + 1);
		if (step.record?.value !== undefined) {
			latest.set(collection, step);
		}
	}

	return (
		<>
			<p className="panel-intro">
				Every message is an AT Protocol record. Two kinds are public, in their
				author's repo; the rest live in spaces the coordinator manages, and the
				space decides who can read them. Open a type to see the latest record of
				this run.
			</p>
			<section className="panel-section" aria-labelledby="messages-heading">
				<header className="panel-section__header">
					<h2 id="messages-heading">Message types of a ride</h2>
					<p className="panel-section__note">
						In the order a ride writes them; names without the{" "}
						<code>{NSID_PREFIX}</code> prefix.
					</p>
				</header>
				{MESSAGE_TYPES.map((type, index) => {
					const nsid = `${NSID_PREFIX}${type.name}`;
					const step = latest.get(nsid);
					return (
						<details key={type.name} className="message-row">
							<summary>
								<span className="message-row__step">{index + 1}</span>
								<span className="message-row__name">{type.name}</span>
								<span className="message-row__count">
									{counts.get(nsid) ?? 0} seen
								</span>
								<span className="message-row__route">
									{type.writer} → {type.where}
								</span>
							</summary>
							<div className="message-row__body">
								<p>{type.purpose}</p>
								<p className="message-row__readers">
									Readable by: {type.readers}
								</p>
								{type.privacy !== undefined && (
									<p className="privacy-note">{type.privacy}</p>
								)}
								{step === undefined ? (
									<p className="empty-note">None in this run yet.</p>
								) : (
									<pre className="json">
										{JSON.stringify(step.record?.value, null, 2)}
									</pre>
								)}
							</div>
						</details>
					);
				})}
			</section>
			<section
				className="panel-section panel-section--private"
				aria-labelledby="privacy-heading"
			>
				<header className="panel-section__header">
					<h2 id="privacy-heading">Who learns what</h2>
					<p className="panel-section__note">
						Nothing about a ride is broadcast: no ride record is public.
					</p>
				</header>
				<ul className="learns-list">
					<li>
						<strong>Rider.</strong> Its exact pickup and destination go only to
						the coordinator, in the request intake space. It reads the task's
						state, the assignment and the taxi's progress in its own task space.
					</li>
					<li>
						<strong>Competing taxis.</strong> They see a coarsened pickup and no
						rider: enough to price the ride, not to know who asked. Their offers
						go only to the coordinator.
					</li>
					<li>
						<strong>Winning taxi.</strong> Only it gets into the task space, and
						with the signed assignment the exact request. Losing taxis are
						simply refused.
					</li>
					<li>
						<strong>PDS hosts.</strong> A space record sits on its author's own
						PDS, outside the public repo, so it never reaches the firehose. It
						is not end-to-end encrypted: whoever runs that PDS could read it, as
						with any data a server keeps.
					</li>
					<li>
						<strong>This page.</strong> It sees everything because the demo
						reads every space with the coordinator's protocol observer. No
						participant can.
					</li>
				</ul>
			</section>
		</>
	);
}
