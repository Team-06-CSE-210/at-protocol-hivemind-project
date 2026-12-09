import * as hivemind from "../../protocol/generated/com/hivemind-network.js";
import type { RecordChange } from "../../protocol/interfaces/internal/atproto_gateway.js";
import type {
	AgentStatus,
	Did,
} from "../../protocol/interfaces/internal/types.js";
import type { Clock } from "../library/clock.js";

// The latest agent.status of every agent that wrote one into the offer intake (ADR-017), for the
// pre-filter of dispatches. In memory: a restart learns them again as the intake replays, and from
// the agents' next reports. Who an agent is, and whether it may serve a task, is decided elsewhere
// (eligibility); this only says what the agent last reported, while that is recent enough.
// Used by: runtime/task_runner.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const STATUS_COLLECTION = hivemind.agent.status.$nsid;
// One status per agent (agent/status.json, key literal:self)
const STATUS_RKEY = "self";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Index
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export class AgentStatusIndex {
	// When each status arrived (the coordinator's clock), as the agent's own clock may differ
	private readonly byAgent = new Map<
		Did,
		{ status: AgentStatus; arrivedAt: number }
	>();

	constructor(
		private readonly clock: Clock,
		// A status older than this counts as unknown
		private readonly maxAgeMs: number,
	) {}

	// Statuses known now, for tests and measurements
	get size(): number {
		return this.byAgent.size;
	}

	// A change in the offer intake: a status that matches its lexicon replaces the agent's last
	// one, a deleted one removes it; anything else is not a status and false
	apply(change: RecordChange): boolean {
		if (
			change.collection !== STATUS_COLLECTION ||
			change.rkey !== STATUS_RKEY
		) {
			return false;
		}
		if (change.action === "delete" || change.record === undefined) {
			this.byAgent.delete(change.author);
			return true;
		}
		const parsed = hivemind.agent.status.main.safeParse(change.record);
		if (parsed.success) {
			this.byAgent.set(change.author, {
				status: parsed.value,
				arrivedAt: this.clock.now().getTime(),
			});
		}
		return true;
	}

	// Whether the agent's last status, if it arrived within maxAgeMs, says it is available
	isAvailable(agent: Did): boolean {
		return this.current(agent)?.operationalStatus === "available";
	}

	// The agent's last status if it arrived within maxAgeMs
	current(agent: Did): AgentStatus | undefined {
		const entry = this.byAgent.get(agent);
		if (entry === undefined) {
			return undefined;
		}
		if (this.clock.now().getTime() - entry.arrivedAt > this.maxAgeMs) {
			this.byAgent.delete(agent);
			return undefined;
		}
		return entry.status;
	}
}
