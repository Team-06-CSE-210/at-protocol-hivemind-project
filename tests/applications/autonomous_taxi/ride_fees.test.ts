import assert from "node:assert/strict";
import { test } from "node:test";
import {
	RideFees,
	rideFeeMinor,
} from "../../../demo/autonomous_taxi/ride_fees.js";

// What the demo's operators pay Hivemind: a share of every completed ride's fare. Pure
// arithmetic, no network.

test("Hivemind's share is the percent of the fare, to the nearest cent", () => {
	assert.equal(rideFeeMinor(1_450, 2), 29);
	// $12.34 at 2% is 24.68 cents
	assert.equal(rideFeeMinor(1_234, 2), 25);
	assert.equal(rideFeeMinor(0, 2), 0);
	assert.equal(rideFeeMinor(1_450, 0), 0);
});

test("an operator owes the share of each ride its taxis completed, and nothing before", () => {
	const fees = new RideFees(2);
	assert.deepEqual(fees.invoiceOf(["taxi-a", "taxi-b"]), {
		completedRides: 0,
		faresMinor: 0,
		feeMinor: 0,
	});

	fees.add("taxi-a", 1_450);
	fees.add("taxi-a", 1_234);
	fees.add("taxi-b", 2_000);
	fees.add("taxi-c", 9_999);

	// Each ride's share is rounded on its own: 29 + 25 + 40
	assert.deepEqual(fees.invoiceOf(["taxi-a", "taxi-b"]), {
		completedRides: 3,
		faresMinor: 4_684,
		feeMinor: 94,
	});
	assert.deepEqual(fees.invoiceOf(["taxi-c"]), {
		completedRides: 1,
		faresMinor: 9_999,
		feeMinor: 200,
	});
	// An operator without taxis owes nothing
	assert.deepEqual(fees.invoiceOf([]), {
		completedRides: 0,
		faresMinor: 0,
		feeMinor: 0,
	});
});
