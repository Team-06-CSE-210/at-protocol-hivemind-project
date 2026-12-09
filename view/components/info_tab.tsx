import type { DemoState } from "../library/demo_state";
import MessagesTab from "./messages_tab";
import ProtocolMonitor from "./protocol_monitor";

// The Info tab: the protocol monitor (how the network's requests went in the latest assignment
// rounds, two charts), then what the Messages tab showed before: every record type a ride writes
// and who learns what.
// Used by: components/demo_view.tsx

export default function InfoTab({
	state,
	monitorRounds,
}: {
	state: DemoState;
	// Assignment rounds the monitor's charts show
	monitorRounds: number;
}) {
	return (
		<>
			<h2 className="info-heading">Protocol monitor</h2>
			<ProtocolMonitor monitor={state.monitor} rounds={monitorRounds} />
			<h2 className="info-heading">Protocol message information</h2>
			<MessagesTab state={state} />
		</>
	);
}
