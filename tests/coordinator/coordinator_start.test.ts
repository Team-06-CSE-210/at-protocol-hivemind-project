import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createMemoryStores } from "../../core/coordinator/data/memory_stores.js";
import { ManualClock } from "../../core/coordinator/library/clock.js";
import {
	ConfigFileError,
	coordinatorConfigsFromArguments,
	DEFAULT_COORDINATOR_CONFIGS,
	firehosesOf,
	LOCAL_COORDINATOR_CONFIGS,
	startCoordinator,
	startInMemoryCoordinator,
} from "../../core/coordinator/main.js";
import { toLocalSimService } from "../../core/coordinator/runtime/xrpc_server.js";
import { LocalSimGateway } from "../../core/protocol/communication/in_memory/at_gateway_localsim.js";
import { AtProtocolNetwork } from "../../core/protocol/communication/in_memory/at_protocol_network.js";
import type { AtprotoGateway } from "../../core/protocol/interfaces/internal/atproto_gateway.js";
import type {
	Did,
	TypedObject,
} from "../../core/protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../../core/protocol/protocol_config/coordinator_service.js";
import { feedSpaceRef } from "../../core/protocol/protocol_config/space_definition.js";
import {
	COORDINATOR,
	DOWNTOWN_FEED,
	FakeSpaceService,
	FEED_OWNER,
	fakeMatching,
	fakeRouter,
	fakeSigner,
	feedDeclaration,
	RIDER,
	START,
} from "./fixtures.js";

// The coordinator as startCoordinator wires it, on the in-memory network: calls arrive through
// the network, public records through its firehose. Spaces stay fake until services/space_service exists.

const COORDINATOR_SERVICE = coordinatorServiceId(COORDINATOR);

// Deliveries on the in-memory network happen on the next microtask
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("startCoordinator", () => {
	test("sets up the intakes, indexes feeds and answers calls", async () => {
		const network = new AtProtocolNetwork();
		const spaces = new FakeSpaceService();
		const stores = createMemoryStores(COORDINATOR);
		const running = await startCoordinator({
			coordinator: COORDINATOR,
			gateway: new LocalSimGateway(network, COORDINATOR),
			stores,
			services: { router: fakeRouter, matching: fakeMatching, spaces },
			signer: fakeSigner,
			clock: new ManualClock(START),
		});
		network.registerService(
			COORDINATOR_SERVICE,
			toLocalSimService(running.api),
		);
		assert.equal(spaces.intakesSetUp, true);

		// 1. A feed declared on the network gets indexed and its space
		const feedOwner = new LocalSimGateway(network, FEED_OWNER);
		await feedOwner.putRecord(
			"com.hivemind-network.feed.declaration",
			"downtown",
			feedDeclaration() as unknown as TypedObject,
		);
		await settle();
		await running.indexer.settled();
		assert.equal(
			(await stores.publicIndex.getFeed(DOWNTOWN_FEED))?.owner,
			FEED_OWNER,
		);
		assert.ok(spaces.feedSpaces.has(DOWNTOWN_FEED));

		// 2. A rider registers through the network
		const rider = new LocalSimGateway(network, RIDER);
		const registration = (await rider.callProcedure(
			COORDINATOR_SERVICE as Did,
			"com.hivemind-network.coordinator.register",
			{ role: "requester" },
		)) as { status: string };
		assert.equal(registration.status, "active");

		await running.stop();
	});

	test("startInMemoryCoordinator runs the real services: a declared feed gets its space", async () => {
		const network = new AtProtocolNetwork();
		const { did, gateway, running } = await startInMemoryCoordinator(
			network,
			COORDINATOR,
			{ clock: new ManualClock(START) },
		);

		// 1. The feed space comes from AtprotoSpaces (S3); the coordinator, its authority, can follow it
		const feedOwner = new LocalSimGateway(network, FEED_OWNER);
		await feedOwner.putRecord(
			"com.hivemind-network.feed.declaration",
			"downtown",
			feedDeclaration() as unknown as TypedObject,
		);
		await settle();
		await running.indexer.settled();
		const stop = await gateway.watchSpace(
			await feedSpaceRef(did, DOWNTOWN_FEED),
			() => {},
		);
		stop();

		// 2. Its calls are answered on the network
		const rider = new LocalSimGateway(network, RIDER);
		const registration = (await rider.callProcedure(
			coordinatorServiceId(COORDINATOR),
			"com.hivemind-network.coordinator.register",
			{ role: "requester" },
		)) as { status: string };
		assert.equal(registration.status, "active");

		await running.stop();
	});

	test("a failed start leaves no firehose subscription open", async () => {
		let openSubscriptions = 0;
		const gateway = {
			watchPublic: async () => {
				openSubscriptions += 1;
				return () => {
					openSubscriptions -= 1;
				};
			},
			getRecord: async () => undefined,
		} as unknown as AtprotoGateway;
		const spaces = new FakeSpaceService();
		spaces.watchOfferIntake = async () => {
			throw new Error("offer intake unreachable");
		};

		await assert.rejects(
			startCoordinator({
				coordinator: COORDINATOR,
				gateway,
				stores: createMemoryStores(COORDINATOR),
				services: { router: fakeRouter, matching: fakeMatching, spaces },
				signer: fakeSigner,
				clock: new ManualClock(START),
			}),
			/offer intake unreachable/,
		);
		assert.equal(openSubscriptions, 0);
		assert.equal(spaces.watchedIntakes(), 0);
	});
});

describe("the coordinator's command line", () => {
	// A --config file in a fresh folder
	const configFile = (content: unknown) => {
		const file = path.join(
			mkdtempSync(path.join(tmpdir(), "hivemind-config-")),
			"hivemind.json",
		);
		writeFileSync(file, JSON.stringify(content));
		return file;
	};

	test("without arguments it runs with the production defaults", async () => {
		assert.deepEqual(
			await coordinatorConfigsFromArguments([]),
			DEFAULT_COORDINATOR_CONFIGS,
		);
	});

	test("--local points at the local Hivemind PDS, keeps nothing and takes operators without payment", async () => {
		const configs = await coordinatorConfigsFromArguments(["--local"]);
		assert.deepEqual(configs, LOCAL_COORDINATOR_CONFIGS);
		assert.equal(configs.identity.pdsUrl, "http://localhost:2583");
		assert.equal(configs.data.databasePath, ":memory:");
		assert.equal(configs.billing.paymentRequired, false);
	});

	test("--config overrides single values and leaves the demo's section alone", async () => {
		const file = configFile({
			identity: {
				accountIdentifier: "coordinator.pds.example.com",
				pdsUrl: "https://pds.example.com",
			},
			runtime: { firehoseUrl: "wss://pds.example.com" },
			observer: { logFile: "from-file.jsonl" },
			demo: { handleDomain: "pds.example.com" },
		});
		const configs = await coordinatorConfigsFromArguments([
			"--config",
			file,
			"--log",
			"protocol.jsonl",
		]);
		assert.equal(configs.identity.pdsUrl, "https://pds.example.com");
		assert.equal(
			configs.identity.serviceUrl,
			DEFAULT_COORDINATOR_CONFIGS.identity.serviceUrl,
		);
		assert.equal(configs.runtime.firehoseUrl, "wss://pds.example.com");
		assert.equal(
			configs.runtime.xrpcPort,
			DEFAULT_COORDINATOR_CONFIGS.runtime.xrpcPort,
		);
		assert.equal(configs.observer.logFile, "protocol.jsonl");
	});

	test("--config sets a deployment's own budgets for precise offers", async () => {
		const budgets = { "com.hivemind-network.mobility.ride": 120 };
		const configs = await coordinatorConfigsFromArguments([
			"--config",
			configFile({ tasks: { refinementBudgetsPerMinute: budgets } }),
		]);
		assert.deepEqual(configs.tasks.refinementBudgetsPerMinute, budgets);
		assert.equal(
			configs.tasks.assignmentIntervalMs,
			DEFAULT_COORDINATOR_CONFIGS.tasks.assignmentIntervalMs,
		);
	});

	test("--config adds the firehoses of further PDSes, as a demo with a PDS of its own needs (ADR-019)", async () => {
		const configs = await coordinatorConfigsFromArguments([
			"--config",
			configFile({ runtime: { moreFirehoseUrls: ["ws://demo-pds:2583"] } }),
		]);
		assert.deepEqual(firehosesOf(configs.runtime), [
			DEFAULT_COORDINATOR_CONFIGS.runtime.firehoseUrl,
			"ws://demo-pds:2583",
		]);
		assert.deepEqual(firehosesOf(DEFAULT_COORDINATOR_CONFIGS.runtime), [
			DEFAULT_COORDINATOR_CONFIGS.runtime.firehoseUrl,
		]);
	});

	test("a misspelled setting, a wrong type or an unknown flag stops the start", async () => {
		for (const content of [
			{ identity: { pdsURL: "https://pds.example.com" } },
			{ runtime: { xrpcPort: "2590" } },
			{ environment: { accountPasswordVariable: "OTHER" } },
			// logFile belongs to the observer, and must be a file name
			{ runtime: { logFile: "protocol.jsonl" } },
			{ observer: { logFile: 42 } },
			// Budgets are numbers of 0 or more, by task type
			{ tasks: { refinementBudgetsPerMinute: 200 } },
			{ tasks: { refinementBudgetsPerMinute: [200] } },
			{
				tasks: {
					refinementBudgetsPerMinute: {
						"com.hivemind-network.mobility.ride": "200",
					},
				},
			},
			{
				tasks: {
					refinementBudgetsPerMinute: {
						"com.hivemind-network.mobility.ride": -1,
					},
				},
			},
			// Further firehoses are a list of WebSocket URLs
			{ runtime: { moreFirehoseUrls: "ws://demo-pds:2583" } },
			{ runtime: { moreFirehoseUrls: ["https://demo-pds.example.org"] } },
			// The protocol fixes the names of the DID entries (ADR-006)
			{ identity: { attestationKeyFragment: "demo_attestation" } },
			{ identity: { serviceFragment: "demo_coordinator" } },
		]) {
			await assert.rejects(
				coordinatorConfigsFromArguments(["--config", configFile(content)]),
				ConfigFileError,
			);
		}
		await assert.rejects(
			coordinatorConfigsFromArguments(["--locale"]),
			ConfigFileError,
		);
		await assert.rejects(
			coordinatorConfigsFromArguments(["--config"]),
			ConfigFileError,
		);
	});
});
