import assert from "node:assert/strict";
import { AtpAgent } from "@atproto/api";
import { TestNetworkNoAppView } from "@atproto/dev-env";
import { installActorDbPool } from "../../core/hivemind_pds/actor_db_pool.js";
import {
	PdsGateway,
	PdsSpaceAuthority,
} from "../../core/protocol/communication/network/at_gateway_pds.js";
import { identityResolverFor } from "../../core/protocol/communication/network/identity_resolver.js";
import { startSpaceNotificationServer } from "../../core/protocol/communication/network/space_notification_server.js";
import {
	SpaceNotificationReceiver,
	SpaceSync,
} from "../../core/protocol/communication/network/space_sync.js";
import { type GatewayWorld, runGatewayContract } from "./gateway_contract.js";

// The same contract against a real PDS and PLC directory, started in this process by
// @atproto/dev-env (both on the frozen Spaces public beta), once with polling and once with push
// (ADR-016): the three accounts share one SpaceSync, as the accounts of one process do. The PDS
// runs in dev mode, so it calls the notification endpoint on localhost. A third run keeps the PDS's
// account databases open between requests, as the local and deployed PDS do
// (core/hivemind_pds/actor_db_pool.ts). About half a minute each.

// Polling fast keeps the test short; the default is 2 s
const POLL_INTERVAL_MS = 100;

runGatewayContract("PDS (frozen Spaces public beta), polling", () =>
	pdsWorld("poll"),
);
runGatewayContract("PDS (frozen Spaces public beta), push", () =>
	pdsWorld("push"),
);
runGatewayContract(
	"PDS (frozen Spaces public beta), push, account databases kept open",
	() => pdsWorld("push", { dbPool: true }),
);

async function pdsWorld(
	follow: "poll" | "push",
	{ dbPool = false }: { dbPool?: boolean } = {},
): Promise<GatewayWorld> {
	const network = await TestNetworkNoAppView.create({});
	const pool = dbPool
		? installActorDbPool(network.pds.ctx.actorStore, {})
		: undefined;
	assert.equal(pool !== undefined, dbPool);
	const didResolver = identityResolverFor(network.plc.url);
	const backgroundErrors: unknown[] = [];
	const onError = (error: unknown) => {
		backgroundErrors.push(error);
		console.error("Background error:", error);
	};

	// Push: one notification endpoint and one SpaceSync for the three accounts
	const notifications = new SpaceNotificationReceiver();
	const server =
		follow === "push"
			? await startSpaceNotificationServer(notifications, 0)
			: undefined;
	const sync =
		server === undefined
			? undefined
			: new SpaceSync({
					endpoint: `http://localhost:${server.port}`,
					notifications,
					onError,
				});

	// Each account logs in with a password, as the demo's accounts do
	async function login(name: string): Promise<AtpAgent> {
		const agent = new AtpAgent({ service: network.pds.url });
		await agent.createAccount({
			handle: `${name}.test`,
			email: `${name}@test.invalid`,
			password: "password",
		});
		return agent;
	}
	function gatewayFor(agent: AtpAgent): PdsGateway {
		return new PdsGateway({
			agent,
			didResolver,
			// The PDS serves its own firehose (com.atproto.sync.subscribeRepos)
			firehoseService: network.pds.url.replace(/^http/, "ws"),
			...(sync === undefined ? {} : { sync }),
			pollIntervalMs: POLL_INTERVAL_MS,
			onError,
		});
	}

	const coordinatorAgent = await login("coordinator");
	return {
		coordinator: {
			gateway: gatewayFor(coordinatorAgent),
			authority: new PdsSpaceAuthority(coordinatorAgent),
		},
		rider: gatewayFor(await login("rider")),
		taxi: gatewayFor(await login("taxi")),
		// A few poll rounds, or a notification and its read
		settle: () =>
			new Promise((resolve) => setTimeout(resolve, 4 * POLL_INTERVAL_MS)),
		close: async () => {
			sync?.stop();
			await server?.close();
			// The pool handed connections out again: most requests found one open
			if (pool !== undefined) {
				const { opened, reused } = pool.stats();
				assert.ok(reused > opened, `${reused} reused, ${opened} opened`);
				await pool.closeAll();
			}
			await network.close();
			if (backgroundErrors.length > 0) {
				throw new AggregateError(
					backgroundErrors,
					`Errors while following spaces by ${follow}`,
				);
			}
		},
	};
}
