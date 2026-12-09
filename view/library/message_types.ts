// The records a ride writes, for the Info tab's message information: who writes each, where it lives and who can
// read it there. From core/protocol/type_definition/msg_types/_msg_types.md,
// core/protocol/interfaces/external/task_lifecycle.md (Who learns what) and the glossary (docs/).
// Used by: components/messages_tab.tsx

export interface MessageType {
	// NSID, without the com.hivemind-network. prefix
	name: string;
	writer: string;
	where: string;
	readers: string;
	// What it says in the ride, in a sentence
	purpose: string;
	// What it keeps from whom, if anything
	privacy?: string;
}

export const NSID_PREFIX = "com.hivemind-network.";

// In the order a ride writes them
export const MESSAGE_TYPES: MessageType[] = [
	{
		name: "feed.declaration",
		writer: "Feed owner",
		where: "Its public repo",
		readers: "Anyone",
		purpose:
			"Declares a zone: its coverage area, task types, access rule and answer window.",
	},
	{
		name: "agent.profile",
		writer: "Taxi (agent)",
		where: "Its public repo",
		readers: "Anyone",
		purpose: "Names the taxi, its operator and what it can do.",
	},
	{
		name: "requester.request",
		writer: "Rider",
		where: "Request intake space",
		readers: "Only the coordinator",
		purpose:
			"The ride request: exact pickup and drop-off, passengers, selection mode.",
		privacy:
			"The exact places never reach the taxis that compete for the ride.",
	},
	{
		name: "coordinator.dispatch",
		writer: "Coordinator",
		where: "Feed space of each matched zone",
		readers:
			"Taxis that follow the zone (only allowlisted ones for a private zone)",
		purpose:
			"Calls for offers. One per matched zone, deleted once assigned. Written again with refine when the coordinator asks the taxis of the best quick estimates for precise offers.",
		privacy:
			"Carries a coarsened pickup and drop-off (about ±400 m) and no requester, so taxis can price the ride without learning who asked.",
	},
	{
		name: "agent.offer",
		writer: "Taxi (agent)",
		where: "Offer intake space",
		readers: "Only the coordinator",
		purpose:
			"Accept with pickup ETA, price and vehicle, or decline with a reason. First a quick estimate in straight lines; a taxi asked for a precise offer writes it again along the roads.",
		privacy: "Neither the rider nor competing operators can read it.",
	},
	{
		name: "coordinator.taskState",
		writer: "Coordinator",
		where: "Task space",
		readers: "Rider; the winning taxi once assigned",
		purpose:
			"The phase of the task, the ranked options (choose mode) and the assigned taxi.",
		privacy:
			"Options are emptied at assignment, because the winning taxi can read this record from then on.",
	},
	{
		name: "requester.selection",
		writer: "Rider",
		where: "Task space",
		readers: "Coordinator; the winning taxi once assigned",
		purpose: "Choose mode: the option the rider picked.",
	},
	{
		name: "coordinator.assignment",
		writer: "Coordinator",
		where: "Task space",
		readers: "Rider and the winning taxi",
		purpose:
			"Gives the ride to one taxi, with the exact request and the coordinator's attestation.",
		privacy:
			"The winning taxi learns the exact places only now; losing taxis are simply refused access, so nothing leaks to them.",
	},
	{
		name: "agent.progress",
		writer: "Assigned taxi",
		where: "Task space",
		readers: "Rider and coordinator",
		purpose:
			"Feedback on the ride: accepted, enRoute, arrived, inProgress, then completed or failed.",
	},
];
