import { setTimeout as sleep } from "node:timers/promises";
import { l } from "@atproto/lex";
import * as hivemind from "../core/protocol/generated/com/hivemind-network.js";
import type { AtprotoGateway } from "../core/protocol/interfaces/internal/atproto_gateway.js";
import type { AgentStatusDraft } from "../core/protocol/interfaces/internal/client_lib.js";
import type { Did } from "../core/protocol/interfaces/internal/types.js";
import { coarsenPoint } from "../core/protocol/protocol_config/coarse_location.js";
import { offerIntakeSpaceRef } from "../core/protocol/protocol_config/space_definition.js";

// The agent's status for the coordinator's pre-filter (ADR-017): written into the offer intake
// as agent.status (rkey self) when the agent starts, every intervalMs after the last report, and
// at once when an assignment starts or ends. The position is rounded to about 500 m before it
// leaves the agent, and the agent counts as busy while it carries out an assignment, whatever its
// behavior says. A failed write is reported and left to the next report.
// Used by: hivemind_agent.ts (HivemindAgent)

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export const DEFAULT_STATUS_INTERVAL_MS = 30_000;
// One status per agent (agent/status.json, key literal:self)
const STATUS_RKEY = "self";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Reporter
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface AgentStatusReporterDependencies {
	gateway: Pick<AtprotoGateway, "putSpaceRecord">;
	coordinator: Did;
	// The behavior's state now (AgentBehavior.status)
	status(): AgentStatusDraft;
	// Real milliseconds until the next report, asked anew each time
	intervalMs?: number | (() => number);
	onError(error: unknown): void;
	now?: () => Date;
	// Injected for tests: wait, and give up waiting when the signal aborts
	sleep?: (delayMs: number, signal: AbortSignal) => Promise<unknown>;
}

export class AgentStatusReporter {
	// Assignments being carried out: the agent is busy while there is one
	private assignments = 0;
	private running = false;
	// Ends the current wait for the next report. A change while a report is being written ends
	// the wait that follows it, so the state after the change always goes out
	private wake = new AbortController();
	private loop?: Promise<void>;

	constructor(private readonly dependencies: AgentStatusReporterDependencies) {}

	// Report now, and then every interval until stop()
	start(): void {
		if (this.running) {
			return;
		}
		this.running = true;
		this.loop = this.run();
	}

	// No more reports; waits for one being written
	async stop(): Promise<void> {
		this.running = false;
		this.wake.abort();
		await this.loop;
	}

	// An assignment starts or ends: report at once, and count the agent busy while one runs
	assignmentStarted(): void {
		this.assignments++;
		this.reportNow();
	}

	assignmentEnded(): void {
		this.assignments = Math.max(0, this.assignments - 1);
		this.reportNow();
	}

	// Cut the wait short: the loop reports at once
	reportNow(): void {
		this.wake.abort();
	}

	private async run(): Promise<void> {
		while (this.running) {
			this.wake = new AbortController();
			await this.write();
			if (!this.running) {
				return;
			}
			await (this.dependencies.sleep ?? defaultSleep)(
				this.intervalMs(),
				this.wake.signal,
			).catch(() => {});
		}
	}

	private async write(): Promise<void> {
		const { gateway, coordinator, onError } = this.dependencies;
		try {
			const draft = this.dependencies.status();
			const collection = hivemind.agent.status.$nsid;
			const record = hivemind.agent.status.main.parse({
				$type: collection,
				operationalStatus:
					this.assignments > 0 ? "busy" : draft.operationalStatus,
				...(draft.position === undefined
					? {}
					: { position: coarsenPoint(draft.position) }),
				...(draft.capacity === undefined ? {} : { capacity: draft.capacity }),
				updatedAt: l.toDatetimeString(this.now()),
			});
			await gateway.putSpaceRecord(
				offerIntakeSpaceRef(coordinator),
				collection,
				STATUS_RKEY,
				l.asUnknown$TypedObject(record),
			);
		} catch (error) {
			onError(error);
		}
	}

	private intervalMs(): number {
		const { intervalMs = DEFAULT_STATUS_INTERVAL_MS } = this.dependencies;
		return typeof intervalMs === "function" ? intervalMs() : intervalMs;
	}

	private now(): Date {
		return (this.dependencies.now ?? (() => new Date()))();
	}
}

// Wait, ending early (rejecting) when the signal aborts; timers do not keep the process alive
function defaultSleep(delayMs: number, signal: AbortSignal): Promise<unknown> {
	return sleep(delayMs, undefined, { signal, ref: false });
}
