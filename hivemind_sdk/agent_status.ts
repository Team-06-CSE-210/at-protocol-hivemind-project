import { setTimeout as sleep } from "node:timers/promises";
import { l } from "@atproto/lex";
import * as hivemind from "../core/protocol/generated/com/hivemind-network.js";
import type { AtprotoGateway } from "../core/protocol/interfaces/internal/atproto_gateway.js";
import type { AgentStatusDraft } from "../core/protocol/interfaces/internal/client_lib.js";
import type {
	AgentStatus,
	Did,
} from "../core/protocol/interfaces/internal/types.js";
import {
	coarsenPoint,
	distanceMeters,
} from "../core/protocol/protocol_config/coarse_location.js";
import { offerIntakeSpaceRef } from "../core/protocol/protocol_config/space_definition.js";

// The agent's status for the coordinator's pre-filter (ADR-017): written into the offer intake
// as agent.status (rkey self) when the agent starts and at once when an assignment starts or ends.
// Every intervalMs it looks again, and writes only if something the pre-filter uses changed: the
// operational status or capacity, or the position by minMoveMeters or more; and at least every
// heartbeatMs, so the coordinator never holds a status older than its statusMaxAgeMs (10 min).
// Each write is also read by everyone following the offer intake. The position is rounded to about
// 500 m before it leaves the agent, and the agent counts as busy while it carries out an
// assignment, whatever its behavior says. A failed write is reported and tried again at the next
// look.
// Used by: hivemind_agent.ts (HivemindAgent)

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export const DEFAULT_STATUS_INTERVAL_MS = 30_000;
// A status unchanged is written again after this long: half the coordinator's statusMaxAgeMs
export const DEFAULT_STATUS_HEARTBEAT_MS = 300_000;
// A move smaller than this is not written on its own; dispatches rank by distance to the pickup,
// which the 500 m grid blurs already
export const DEFAULT_STATUS_MIN_MOVE_METERS = 1_000;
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
	// Real milliseconds until the next look, asked anew each time
	intervalMs?: number | (() => number);
	// Real milliseconds after which an unchanged status is written again
	heartbeatMs?: number;
	// Meters the position must move to be written on its own
	minMoveMeters?: number;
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
	// The next look writes whatever changed (at start, after an assignment started or ended, after
	// a failed write)
	private forced = true;
	// The last status written, and when (ms)
	private last?: { status: AgentStatus; at: number };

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
		this.forced = true;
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
		const forced = this.forced;
		this.forced = false;
		try {
			const draft = this.dependencies.status();
			const collection = hivemind.agent.status.$nsid;
			const now = this.now();
			const record = hivemind.agent.status.main.parse({
				$type: collection,
				operationalStatus:
					this.assignments > 0 ? "busy" : draft.operationalStatus,
				...(draft.position === undefined
					? {}
					: { position: coarsenPoint(draft.position) }),
				...(draft.capacity === undefined ? {} : { capacity: draft.capacity }),
				updatedAt: l.toDatetimeString(now),
			});
			if (!forced && !this.worthWriting(record, now.getTime())) {
				return;
			}
			await gateway.putSpaceRecord(
				offerIntakeSpaceRef(coordinator),
				collection,
				STATUS_RKEY,
				l.asUnknown$TypedObject(record),
			);
			this.last = { status: record, at: now.getTime() };
		} catch (error) {
			this.forced = true;
			onError(error);
		}
	}

	// Whether the pre-filter would see a difference, or the last write is getting old
	private worthWriting(status: AgentStatus, nowMs: number): boolean {
		const { last } = this;
		const {
			heartbeatMs = DEFAULT_STATUS_HEARTBEAT_MS,
			minMoveMeters = DEFAULT_STATUS_MIN_MOVE_METERS,
		} = this.dependencies;
		if (last === undefined || nowMs - last.at >= heartbeatMs) {
			return true;
		}
		const before = last.status;
		if (
			before.operationalStatus !== status.operationalStatus ||
			JSON.stringify(before.capacity) !== JSON.stringify(status.capacity)
		) {
			return true;
		}
		if (before.position === undefined || status.position === undefined) {
			return before.position !== status.position;
		}
		return distanceMeters(before.position, status.position) >= minMoveMeters;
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
