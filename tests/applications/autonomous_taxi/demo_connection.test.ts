import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LOCAL_COORDINATOR_CONFIGS } from "../../../core/coordinator/main.js";
import { DEFAULT_DEMO_CONFIG } from "../../../demo/autonomous_taxi/config/demo_config.js";
import {
	connectInMemory,
	connectToPds,
	DemoSetupError,
	pdsTargetOf,
} from "../../../demo/autonomous_taxi/demo_connection.js";

// What --network chooses: the local PDS of start_local.ts, or a deployment's config file. The
// rides themselves are run by demo_network.test.ts (in memory) and tests/e2e/ (on a PDS).

function configFile(content: unknown): string {
	const file = path.join(
		mkdtempSync(path.join(tmpdir(), "hivemind-demo-")),
		"hivemind.json",
	);
	writeFileSync(file, JSON.stringify(content));
	return file;
}

test("--network local uses the coordinator's local configs and .test handles", async () => {
	const target = await pdsTargetOf("local");
	assert.deepEqual(target.configs, LOCAL_COORDINATOR_CONFIGS);
	assert.equal(target.handleDomain, "test");
});

test("--network <file> reads the deployment's config file, the coordinator's and the demo's parts", async () => {
	const target = await pdsTargetOf(
		configFile({
			identity: {
				accountIdentifier: "coordinator.pds.example.com",
				pdsUrl: "https://pds.example.com",
			},
			demo: { handleDomain: "pds.example.com" },
		}),
	);
	assert.equal(target.configs.identity.pdsUrl, "https://pds.example.com");
	assert.equal(target.handleDomain, "pds.example.com");
});

// ADR-019: the demo's accounts can live on a PDS of their own
test("the demo's accounts go to a PDS of their own: locally with --demo-pds, in a deployment by demo.pdsUrl", async () => {
	const local = await pdsTargetOf("local", { demoPds: true });
	assert.equal(local.accountsPdsUrl, "http://localhost:2584");
	assert.equal(local.handleDomain, "test2");
	assert.equal(
		local.configs.identity.pdsUrl,
		LOCAL_COORDINATOR_CONFIGS.identity.pdsUrl,
	);
	assert.equal((await pdsTargetOf("local")).accountsPdsUrl, undefined);

	const deployed = await pdsTargetOf(
		configFile({
			demo: {
				handleDomain: "demo-pds.example.com",
				pdsUrl: "https://demo-pds.example.com",
			},
		}),
	);
	assert.equal(deployed.accountsPdsUrl, "https://demo-pds.example.com");
	assert.equal(deployed.handleDomain, "demo-pds.example.com");
	await assert.rejects(
		pdsTargetOf(
			configFile({
				demo: { handleDomain: "demo-pds.example.com", pdsUrl: 42 },
			}),
		),
		DemoSetupError,
	);
});

test("a config file without the demo's handle domain is refused", async () => {
	await assert.rejects(
		pdsTargetOf(
			configFile({ identity: { pdsUrl: "https://pds.example.com" } }),
		),
		DemoSetupError,
	);
});

test("on a PDS the demo needs its accounts' password", async () => {
	await assert.rejects(
		connectToPds(
			{
				configs: {
					...LOCAL_COORDINATOR_CONFIGS,
					identity: {
						...LOCAL_COORDINATOR_CONFIGS.identity,
						accountIdentifier: "did:plc:somecoordinator",
					},
				},
				handleDomain: "test",
			},
			DEFAULT_DEMO_CONFIG,
			{ onProtocolLog: () => {}, onError: () => {} },
			{},
		),
		/HIVEMIND_DEMO_PASSWORD/,
	);
});

test("on a PDS the demo's speed changes follow the deployment's round interval", async () => {
	const connection = await connectToPds(
		{
			configs: {
				...LOCAL_COORDINATOR_CONFIGS,
				identity: {
					...LOCAL_COORDINATOR_CONFIGS.identity,
					accountIdentifier: "did:plc:somecoordinator",
				},
				tasks: {
					...LOCAL_COORDINATOR_CONFIGS.tasks,
					assignmentIntervalMs: 15_000,
				},
			},
			handleDomain: "test",
		},
		DEFAULT_DEMO_CONFIG,
		{ onProtocolLog: () => {}, onError: () => {}, onNote: () => {} },
		{ HIVEMIND_DEMO_PASSWORD: "demo-password" },
	);
	try {
		assert.equal(connection.assignmentIntervalMs, 15_000);
		assert.notEqual(DEFAULT_DEMO_CONFIG.assignmentIntervalMs, 15_000);
		// Without the coordinator's password its timings cannot follow the speed (ADR-020)
		assert.equal(connection.setTimingScale, undefined);
	} finally {
		await connection.stop();
	}
});

test("in memory the coordinator's timings follow the speed (ADR-020)", async () => {
	const connection = await connectInMemory(DEFAULT_DEMO_CONFIG, {
		onProtocolLog: () => {},
		onError: (error) => assert.fail(String(error)),
	});
	try {
		assert.ok(connection.setTimingScale !== undefined);
		assert.equal(
			await connection.setTimingScale(1_000),
			DEFAULT_DEMO_CONFIG.assignmentIntervalMs * 10,
		);
		assert.equal(
			await connection.setTimingScale(100),
			DEFAULT_DEMO_CONFIG.assignmentIntervalMs,
		);
	} finally {
		await connection.stop();
	}
});
