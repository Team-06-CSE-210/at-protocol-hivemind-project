// How the running coordinator talks to the network.
// Used by: main.ts

export interface RuntimeConfig {
	// How the coordinator learns of changes in the spaces it follows (ADR-016):
	// push   the space host notifies its XRPC server (spaceNotifyUrl), and only then is a space
	//        read; it must be reachable from the space host (https on a public PDS)
	// poll   every spacePollIntervalMs, where the space host cannot reach the coordinator
	readonly followSpaces: "push" | "poll";
	// With push: every this many ms each followed space is listed again, in case a notification
	// was lost
	readonly spaceResyncIntervalMs: number;
	// With poll: how often followed spaces are checked for new records
	readonly spacePollIntervalMs: number;
	// WebSocket URL of the relay (or PDS) whose firehose feeds the public-record index
	readonly firehoseUrl: string;
	// Firehoses of further PDSes whose accounts publish records the index needs (feed
	// declarations, agent profiles), where no relay gathers them: the demo's own PDS for its
	// taxis and riders (ADR-019). None by default
	readonly moreFirehoseUrls?: readonly string[];
	// Port of the coordinator's XRPC server
	readonly xrpcPort: number;
	// With push: the URL the space host calls; without one, identity.serviceUrl (the XRPC server)
	readonly spaceNotifyUrl?: string;
}

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
	followSpaces: "push",
	spaceResyncIntervalMs: 60_000,
	spacePollIntervalMs: 2_000,
	firehoseUrl: "wss://bsky.network",
	xrpcPort: 2_590,
};

// The local Hivemind PDS (LOCAL_IDENTITY_CONFIG): its own firehose stands in for the relay. It
// runs in dev mode, so it calls back the coordinator at its local URL
export const LOCAL_RUNTIME_CONFIG: RuntimeConfig = {
	...DEFAULT_RUNTIME_CONFIG,
	spacePollIntervalMs: 500,
	firehoseUrl: "ws://localhost:2583",
};
