import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_BILLING_CONFIG } from "../../core/coordinator/config/billing_config.js";
import { createMemoryStores } from "../../core/coordinator/data/memory_stores.js";
import { ManualClock } from "../../core/coordinator/library/clock.js";
import { CoordinatorApiHandlers } from "../../core/coordinator/runtime/api_handlers.js";
import { BillingRuntime } from "../../core/coordinator/runtime/billing.js";
import { PublicIndexer } from "../../core/coordinator/runtime/public_indexer.js";
import { LocalSimGateway } from "../../core/protocol/communication/in_memory/at_gateway_localsim.js";
import { AtProtocolNetwork } from "../../core/protocol/communication/in_memory/at_protocol_network.js";
import type { AtprotoGateway } from "../../core/protocol/interfaces/internal/atproto_gateway.js";
import type { AgentClientOptions } from "../../core/protocol/interfaces/internal/client_lib.js";
import type { RegisterInput } from "../../core/protocol/interfaces/internal/coordinator_api.js";
import { coordinatorServiceId } from "../../core/protocol/protocol_config/coordinator_service.js";
import { HivemindAgent } from "../../hivemind_sdk/hivemind_agent.js";
import {
	FeedDeclarationError,
	HivemindOrganization,
} from "../../hivemind_sdk/hivemind_organization.js";
import {
	COORDINATOR,
	DOWNTOWN_FEED,
	FakeSpaceService,
	FEED_OWNER,
	feedDeclaration,
	OPERATOR,
	PRIVATE_FEED,
	START,
	TAXI_ONE,
} from "../coordinator/fixtures.js";

// Onboarding as K1 describes it: the operator registers and pays, the agent publishes its profile,
// and the operator enrolls the agent, against the coordinator's real register handler on the
// in-memory network. The other tests check what HivemindOrganization sends and accepts.

test("an active operator can enroll an agent after its profile is published and indexed", async (t) => {
	const network = new AtProtocolNetwork();
	const stores = createMemoryStores(COORDINATOR);
	const coordinatorGateway = new LocalSimGateway(network, COORDINATOR);
	const indexer = new PublicIndexer({
		gateway: coordinatorGateway,
		publicIndex: stores.publicIndex,
		spaces: new FakeSpaceService(),
	});
	const api = new CoordinatorApiHandlers({
		coordinator: COORDINATOR,
		gateway: coordinatorGateway,
		stores,
		indexer,
		clock: new ManualClock(START),
	});
	const billing = new BillingRuntime(stores, DEFAULT_BILLING_CONFIG);

	// Registered under its service identifier, as the coordinator's DID document names it
	network.registerService(coordinatorServiceId(COORDINATOR), {
		procedures: {
			"com.hivemind-network.coordinator.register": (caller, input) =>
				api.register(caller, input as RegisterInput),
		},
	});

	await indexer.start();
	t.after(() => indexer.stop());

	const organization = new HivemindOrganization({
		gateway: new LocalSimGateway(network, OPERATOR),
		coordinator: COORDINATOR,
	});
	const profile: AgentClientOptions["profile"] = {
		displayName: "Test taxi",
		operator: OPERATOR,
		taskTypes: ["com.hivemind-network.mobility.ride"],
		feeds: [DOWNTOWN_FEED],
	};
	const agentErrors: unknown[] = [];
	const agent = new HivemindAgent({
		gateway: new LocalSimGateway(network, TAXI_ONE),
		coordinator: COORDINATOR,
		profile,
		trustedCoordinators: [COORDINATOR],
		behavior: {
			onDispatch: async () => ({ decision: "decline" }),
			onAssignment: async () => {},
		},
		onError: (error) => agentErrors.push(error),
	});

	const initialRegistration = await organization.registerAsOperator();
	assert.equal(initialRegistration.subject, OPERATOR);
	assert.equal(initialRegistration.role, "operator");
	assert.equal(initialRegistration.status, "pendingPayment");

	await billing.applyPaymentEvent(OPERATOR, "paymentSucceeded");
	assert.equal((await organization.registerAsOperator()).status, "active");

	// The profile comes first: enrollment checks that it names this operator
	await agent.publishProfile();

	// Enrollment reads the profile from the agent's repo and indexes it, so it need not wait for
	// the firehose
	const agentRegistration = await organization.enrollAgent(TAXI_ONE);
	assert.equal(agentRegistration.subject, TAXI_ONE);
	assert.equal(agentRegistration.role, "agent");
	assert.equal(agentRegistration.operator, OPERATOR);
	assert.equal(agentRegistration.status, "active");
	assert.deepEqual(await stores.participants.get(TAXI_ONE), agentRegistration);

	const indexedProfile = await stores.publicIndex.getAgentProfile(TAXI_ONE);
	assert.ok(indexedProfile);
	assert.equal(indexedProfile.operator, profile.operator);
	assert.deepEqual(indexedProfile.taskTypes, profile.taskTypes);
	assert.deepEqual(indexedProfile.feeds, profile.feeds);
	assert.deepEqual(agentErrors, []);
});

test("registration calls the coordinator through its service identifier, as PdsGateway requires", async () => {
	const calls: Array<{ service: string; input: unknown }> = [];
	const registration = {
		subject: OPERATOR,
		role: "operator",
		status: "pendingPayment",
		registeredAt: "2026-11-19T12:00:00.000Z",
	};
	// A bare DID would be refused by PdsGateway.callProcedure before any request is sent
	const gateway = {
		callProcedure: async (service: string, _method: string, input: unknown) => {
			calls.push({ service, input });
			return registration;
		},
	} as unknown as AtprotoGateway;
	const organization = new HivemindOrganization({
		gateway,
		coordinator: COORDINATOR,
	});

	await organization.registerAsOperator();
	await organization.enrollAgent(TAXI_ONE);

	assert.deepEqual(calls, [
		{
			service: `${COORDINATOR}#hivemind_coordinator`,
			input: { role: "operator" },
		},
		{
			service: `${COORDINATOR}#hivemind_coordinator`,
			input: { role: "agent", subject: TAXI_ONE },
		},
	]);
});

test("rejects an answer from the coordinator that is not a registration", async () => {
	const gateway = {
		callProcedure: async () => ({ subject: OPERATOR, role: "operator" }),
	} as unknown as AtprotoGateway;
	const organization = new HivemindOrganization({
		gateway,
		coordinator: COORDINATOR,
	});

	await assert.rejects(organization.registerAsOperator(), /status/);
});

// The feed owner's view of K2: declare a zone, and the coordinator's indexer turns it into a feed
// with its own feed space
test("a declared feed is indexed by the coordinator and gets its feed space", async (t) => {
	const network = new AtProtocolNetwork();
	const stores = createMemoryStores(COORDINATOR);
	const spaces = new FakeSpaceService();
	const indexer = new PublicIndexer({
		gateway: new LocalSimGateway(network, COORDINATOR),
		publicIndex: stores.publicIndex,
		spaces,
	});
	await indexer.start();
	t.after(() => indexer.stop());
	const owner = new HivemindOrganization({
		gateway: new LocalSimGateway(network, FEED_OWNER),
		coordinator: COORDINATOR,
	});
	const { $type, createdAt, ...draft } = feedDeclaration();

	const uri = await owner.declareFeed("downtown", draft);
	assert.equal(
		uri,
		`at://${FEED_OWNER}/com.hivemind-network.feed.declaration/downtown`,
	);
	// The firehose delivers on a later turn of the event loop
	await new Promise((resolve) => setTimeout(resolve, 10));
	await indexer.settled();
	const feeds = await stores.publicIndex.listFeeds();
	assert.deepEqual(
		feeds.map((feed) => feed.uri),
		[uri],
	);
	assert.deepEqual([...spaces.feedSpaces], [uri]);

	// Declaring it again under the same key updates the feed instead of adding one
	await owner.declareFeed("downtown", { ...draft, answerWindowMs: 20_000 });
	await new Promise((resolve) => setTimeout(resolve, 10));
	await indexer.settled();
	const [updated] = await stores.publicIndex.listFeeds();
	assert.equal(updated.declaration.answerWindowMs, 20_000);
	assert.equal((await stores.publicIndex.listFeeds()).length, 1);
});

test("declareFeed refuses a declaration for another coordinator or one its lexicon refuses", async () => {
	const written: unknown[] = [];
	const gateway = {
		putRecord: async (...args: unknown[]) => {
			written.push(args);
			return "at://unused";
		},
	} as unknown as AtprotoGateway;
	const owner = new HivemindOrganization({ gateway, coordinator: COORDINATOR });
	const { $type, createdAt, ...draft } = feedDeclaration();

	await assert.rejects(
		owner.declareFeed("downtown", {
			...draft,
			coordinator: "did:example:other-coordinator",
		}),
		FeedDeclarationError,
	);
	await assert.rejects(
		owner.declareFeed("downtown", { ...draft, taskTypes: undefined } as never),
	);
	assert.deepEqual(written, []);
});

test("setFeedMember calls the coordinator's setFeedMember with the allowlist entry", async () => {
	const calls: Array<{ service: string; method: string; input: unknown }> = [];
	const gateway = {
		callProcedure: async (service: string, method: string, input: unknown) => {
			calls.push({ service, method, input });
			return undefined;
		},
	} as unknown as AtprotoGateway;
	const owner = new HivemindOrganization({ gateway, coordinator: COORDINATOR });

	await owner.setFeedMember({
		feed: PRIVATE_FEED,
		subject: TAXI_ONE,
		allowed: true,
	});
	assert.deepEqual(calls, [
		{
			service: `${COORDINATOR}#hivemind_coordinator`,
			method: "com.hivemind-network.coordinator.setFeedMember",
			input: { feed: PRIVATE_FEED, subject: TAXI_ONE, allowed: true },
		},
	]);
});
