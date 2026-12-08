import assert from "node:assert/strict";
import test from "node:test";
import {
	scaledIntervalMs,
	timingPercent,
} from "../../../demo/autonomous_taxi/simulation/time_scale.js";

// The demo's waits keep their simulated length at every speed: set in real time at the fleet's
// own speed (10x), they last ten times as long at 1x and half as long at 20x. The coordinator's
// timings follow in percent (ADR-020).

test("a wait keeps its simulated length at every speed", () => {
	// 30 s at 10x: 300 simulated seconds
	assert.equal(scaledIntervalMs(30_000, 10, 10), 30_000);
	assert.equal(scaledIntervalMs(30_000, 1, 10), 300_000);
	assert.equal(scaledIntervalMs(30_000, 20, 10), 15_000);
	for (const timeScale of [1, 2, 5, 10, 20]) {
		assert.equal(scaledIntervalMs(30_000, timeScale, 10) * timeScale, 300_000);
	}
});

test("the coordinator's timings in percent: ten times as long at 1x, half at 20x", () => {
	assert.equal(timingPercent(1, 10), 1_000);
	assert.equal(timingPercent(5, 10), 200);
	assert.equal(timingPercent(10, 10), 100);
	assert.equal(timingPercent(3, 10), 333);
	assert.equal(timingPercent(20, 10), 50);
});
