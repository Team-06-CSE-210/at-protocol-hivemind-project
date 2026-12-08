import type { Invoice } from "./demo_events.js";

// What the demo's operators pay Hivemind: a share of the fare of every ride one of their taxis
// completes (DemoConfig.rideFee), and nothing else. The runner keeps the tally of this run for the
// page's Operators & billing tab. A stand-in for the payment service: the coordinator's own
// billing rules (core/coordinator/library/billing_rules.ts) are not what the page shows.
// Used by: run_demo.ts

// Part of DemoConfig (config/demo_config.ts, rideFee)
export interface RideFeeConfig {
	// Hivemind's share of a completed ride's fare, in percent
	readonly percent: number;
	// The currency of the fares and of the fee (ISO 4217)
	readonly currency: string;
}

const NOTHING_OWED: Invoice = { completedRides: 0, faresMinor: 0, feeMinor: 0 };

// Hivemind's share of one fare, rounded to a whole minor unit (cent)
export function rideFeeMinor(fareMinor: number, percent: number): number {
	return Math.round((fareMinor * percent) / 100);
}

// The completed rides of this run, by taxi
export class RideFees {
	private readonly byTaxi = new Map<string, Invoice>();

	// Keep the share
	constructor(private readonly percent: number) {}

	// A taxi completed a ride at this fare: one more on its tally, with Hivemind's share of it
	add(taxi: string, fareMinor: number): void {
		const tally = this.byTaxi.get(taxi) ?? NOTHING_OWED;
		this.byTaxi.set(taxi, {
			completedRides: tally.completedRides + 1,
			faresMinor: tally.faresMinor + fareMinor,
			feeMinor: tally.feeMinor + rideFeeMinor(fareMinor, this.percent),
		});
	}

	// What the operator of these taxis owes so far
	invoiceOf(taxis: string[]): Invoice {
		return taxis
			.map((taxi) => this.byTaxi.get(taxi) ?? NOTHING_OWED)
			.reduce(
				(sum, tally) => ({
					completedRides: sum.completedRides + tally.completedRides,
					faresMinor: sum.faresMinor + tally.faresMinor,
					feeMinor: sum.feeMinor + tally.feeMinor,
				}),
				NOTHING_OWED,
			);
	}
}
