import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type MonitorConfig,
	RequestMonitor,
} from "../../../demo/autonomous_taxi/request_monitor.js";

// The requests' outcomes per assignment round, for the page's Info tab. Pure counting; the time
// is passed in.

const CONFIG: MonitorConfig = {
	steps: 4,
	searches: 3,
	stepMs: 10_000,
	sendDelayMs: 500,
};
const STEP_MS = 10_000;
// A round's start: a multiple of the round's length since 1970
const ROUND = 1_000 * STEP_MS;

test("outcomes count in the round they are seen in, and in the totals", () => {
	const monitor = new RequestMonitor(CONFIG);
	monitor.note({ assigned: true, search: 1 }, ROUND, STEP_MS);
	monitor.note({ assigned: true, search: 1 }, ROUND + 20, STEP_MS);
	monitor.note({ assigned: true, search: 2 }, ROUND + 9_999, STEP_MS);
	monitor.note({ assigned: false }, ROUND + STEP_MS, STEP_MS);

	assert.deepEqual(monitor.view(ROUND + STEP_MS + 1, STEP_MS), {
		stepMs: STEP_MS,
		steps: [
			{ assignedBySearch: [2, 1, 0], unassigned: 0 },
			{ assignedBySearch: [0, 0, 0], unassigned: 1 },
		],
		totals: { assignedBySearch: [2, 1, 0], unassigned: 1 },
	});
});

test("a round in which nothing was decided is a step of its own, and only the newest are kept", () => {
	const monitor = new RequestMonitor(CONFIG);
	monitor.note({ assigned: true, search: 3 }, ROUND, STEP_MS);
	// Three rounds later, the first without any outcome in between
	monitor.note({ assigned: true, search: 1 }, ROUND + 3 * STEP_MS, STEP_MS);

	assert.deepEqual(monitor.view(ROUND + 3 * STEP_MS, STEP_MS).steps, [
		{ assignedBySearch: [0, 0, 1], unassigned: 0 },
		{ assignedBySearch: [0, 0, 0], unassigned: 0 },
		{ assignedBySearch: [0, 0, 0], unassigned: 0 },
		{ assignedBySearch: [1, 0, 0], unassigned: 0 },
	]);

	// Two more rounds: the oldest two are gone, the totals keep them
	const later = monitor.view(ROUND + 5 * STEP_MS, STEP_MS);
	assert.equal(later.steps.length, CONFIG.steps);
	assert.deepEqual(later.steps[1], {
		assignedBySearch: [1, 0, 0],
		unassigned: 0,
	});
	assert.deepEqual(later.totals, {
		assignedBySearch: [1, 0, 1],
		unassigned: 0,
	});
});

test("a search past the last one told apart counts as the last, one below the first as the first", () => {
	const monitor = new RequestMonitor(CONFIG);
	monitor.note({ assigned: true, search: 5 }, ROUND, STEP_MS);
	monitor.note({ assigned: true, search: 0 }, ROUND, STEP_MS);

	assert.deepEqual(monitor.view(ROUND, STEP_MS).totals, {
		assignedBySearch: [1, 0, 1],
		unassigned: 0,
	});
});

test("a new round length starts a new step, and a long silence adds no more steps than are kept", () => {
	const monitor = new RequestMonitor(CONFIG);
	monitor.note({ assigned: true, search: 1 }, ROUND, STEP_MS);
	// The speed doubled: rounds of half the length
	monitor.note({ assigned: false }, ROUND + 100, STEP_MS / 2);
	assert.deepEqual(monitor.view(ROUND + 100, STEP_MS / 2).steps, [
		{ assignedBySearch: [1, 0, 0], unassigned: 0 },
		{ assignedBySearch: [0, 0, 0], unassigned: 1 },
	]);

	const muchLater = monitor.view(ROUND + 1_000 * STEP_MS, STEP_MS / 2);
	assert.equal(muchLater.steps.length, CONFIG.steps);
	assert.ok(
		muchLater.steps.every(
			({ assignedBySearch, unassigned }) =>
				unassigned === 0 && assignedBySearch.every((count) => count === 0),
		),
	);
});

test("what the page gets is a copy: later outcomes do not change it", () => {
	const monitor = new RequestMonitor(CONFIG);
	const before = monitor.view(ROUND, STEP_MS);
	monitor.note({ assigned: true, search: 1 }, ROUND, STEP_MS);

	assert.deepEqual(before.steps, [
		{ assignedBySearch: [0, 0, 0], unassigned: 0 },
	]);
	assert.deepEqual(before.totals, {
		assignedBySearch: [0, 0, 0],
		unassigned: 0,
	});
});
