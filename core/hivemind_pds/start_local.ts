import { pathToFileURL } from "node:url";
import { AtpAgent } from "@atproto/api";
import { P256Keypair } from "@atproto/crypto";
import {
	mockNetworkUtilities,
	TestNetworkNoAppView,
	TestPds,
} from "@atproto/dev-env";
import { DEFAULT_ENVIRONMENT_CONFIG } from "../coordinator/config/environment_config.js";
import {
	DEFAULT_IDENTITY_CONFIG,
	LOCAL_IDENTITY_CONFIG,
} from "../coordinator/config/identity_config.js";
import { readSecrets } from "../coordinator/library/environment.js";
import {
	installNativeCrypto,
	NATIVE_CRYPTO_NOTE,
} from "../protocol/communication/native_crypto.js";
import type { Did } from "../protocol/interfaces/internal/types.js";
import { DB_POOL_NOTE, installActorDbPool } from "./actor_db_pool.js";
import { publishCoordinatorIdentity as publishEntries } from "./coordinator_identity.js";
import { LOCAL_DEMO_HANDLE_DOMAIN, LOCAL_DEMO_PDS_PORT } from "./pds_config.js";

// Development only: a Hivemind PDS and a PLC directory in this process (@atproto/dev-env, on the
// frozen Spaces public beta), with the coordinator's account and its DID entries (ADR-006). Production
// runs the official PDS with pds.env.example instead. Stops with Ctrl+C; nothing is kept.
//
// Run: HIVEMIND_ACCOUNT_PASSWORD=<choose one> HIVEMIND_ATTESTATION_KEY=<hex> \
//      node dist/core/hivemind_pds/start_local.js [--demo-pds]
// With --demo-pds a second PDS for the demo's accounts runs beside it (ADR-019); with
// --demo-pds-only, started after the first, the second runs in a process of its own
// A key for local use: node dist/scripts/generate_attestation_key.js

// Handle of the coordinator account; dev-env PDSes serve handles under .test
const LOCAL_COORDINATOR_HANDLE = "coordinator.test";

export interface LocalHivemindPds {
	pdsUrl: string;
	plcUrl: string;
	// The second PDS for the demo's accounts, if started
	demoPdsUrl?: string;
	coordinatorDid: Did;
	// The coordinator account's session
	coordinatorAgent: AtpAgent;
	// Whether its account databases stay open between requests (actor_db_pool.ts)
	dbPool: boolean;
	// Adds #hivemind_attestation and #hivemind_coordinator to the coordinator's did:plc.
	// serviceUrl: where the coordinator's XRPC server listens, e.g. http://localhost:2590
	publishCoordinatorIdentity(
		attestationDidKey: string,
		serviceUrl: string,
	): Promise<void>;
	close(): Promise<void>;
}

// Ports to listen on; any free port when left out, as the tests do, so they can run side by side.
// demoPdsPort: also a second PDS on the same PLC directory for the demo's accounts (ADR-019)
export interface LocalHivemindPdsPorts {
	pdsPort?: number;
	plcPort?: number;
	demoPdsPort?: number;
}

export async function startLocalHivemindPds(
	coordinatorPassword: string,
	{ pdsPort, plcPort, demoPdsPort }: LocalHivemindPdsPorts = {},
): Promise<LocalHivemindPds> {
	// 1. PDS and PLC directory, and the demo's PDS beside them, its accounts' handles under .test2;
	//    each keeps its account databases open between requests (actor_db_pool.ts)
	const network = await TestNetworkNoAppView.create({
		...(pdsPort === undefined ? {} : { pds: { port: pdsPort } }),
		...(plcPort === undefined ? {} : { plc: { port: plcPort } }),
	});
	const pool = installActorDbPool(network.pds.ctx.actorStore);
	let demoPds: TestPds | undefined;
	if (demoPdsPort !== undefined) {
		try {
			demoPds = await startLocalDemoPds(network.plc.url, demoPdsPort);
		} catch (error) {
			await network.close();
			throw error;
		}
		// Each PDS resolves the other's handles and DIDs without DNS
		mockNetworkUtilities([network.pds, demoPds]);
	}
	const close = async () => {
		await demoPds?.close();
		await pool?.closeAll();
		await network.close();
	};

	// 2. The coordinator's account, with the password the coordinator will log in with
	//    If that fails, the PDS and PLC directory stop again
	const agent = new AtpAgent({ service: network.pds.url });
	try {
		await agent.createAccount({
			handle: LOCAL_COORDINATOR_HANDLE,
			email: "coordinator@test.invalid",
			password: coordinatorPassword,
		});
	} catch (error) {
		await close();
		throw error;
	}
	const coordinatorDid = agent.assertDid;

	// 3. Publishing the DID entries: dev-env sends no mail, so the token is read from the PDS's
	//    database
	const publishCoordinatorIdentity = (
		attestationDidKey: string,
		serviceUrl: string,
	) =>
		publishEntries(
			agent,
			{ ...DEFAULT_IDENTITY_CONFIG, serviceUrl },
			attestationDidKey,
			{
				readAfterRequest: async () => {
					const { token } = await network.pds.ctx.accountManager.db.db
						.selectFrom("email_token")
						.select("token")
						.where("did", "=", coordinatorDid)
						.where("purpose", "=", "plc_operation")
						.executeTakeFirstOrThrow();
					return token;
				},
			},
		);

	return {
		pdsUrl: network.pds.url,
		plcUrl: network.plc.url,
		...(demoPds === undefined ? {} : { demoPdsUrl: demoPds.url }),
		coordinatorDid,
		coordinatorAgent: agent,
		dbPool: pool !== undefined,
		publishCoordinatorIdentity,
		close,
	};
}

// The demo's PDS alone, on the PLC directory of a running local Hivemind PDS: its accounts' handles
// end in .test2. In this process (--demo-pds) or its own (--demo-pds-only), as the server runs it,
// its account databases kept open between requests too
export async function startLocalDemoPds(
	plcUrl: string,
	port: number,
): Promise<TestPds> {
	const demoPds = await TestPds.create({
		didPlcUrl: plcUrl,
		port,
		serviceHandleDomains: [`.${LOCAL_DEMO_HANDLE_DOMAIN}`],
	});
	const pool = installActorDbPool(demoPds.ctx.actorStore);
	if (pool !== undefined) {
		const close = demoPds.close.bind(demoPds);
		demoPds.close = async () => {
			await pool.closeAll();
			await close();
		};
	}
	return demoPds;
}

async function runFromCommandLine(): Promise<void> {
	if (installNativeCrypto()) {
		console.log(NATIVE_CRYPTO_NOTE);
	}
	// Only the demo's PDS, in a process of its own beside a running start_local.js
	if (process.argv.includes("--demo-pds-only")) {
		const { plcUrl } = LOCAL_IDENTITY_CONFIG;
		const demoPds = await startLocalDemoPds(plcUrl, LOCAL_DEMO_PDS_PORT);
		console.log(
			`Demo PDS:    ${demoPds.url} (handles .${LOCAL_DEMO_HANDLE_DOMAIN}, on ${plcUrl})`,
		);
		console.log(
			"Next: the coordinator with runtime.moreFirehoseUrls naming its firehose, and the demo with --demo-pds",
		);
		process.once("SIGINT", () => {
			demoPds.close().then(() => process.exit(0));
		});
		return;
	}
	// 1. Both secrets from the environment; the attestation key's public half goes into the DID
	const { accountPassword, attestationKeyHex } = readSecrets(
		DEFAULT_ENVIRONMENT_CONFIG,
	);
	const attestationKey = await P256Keypair.import(attestationKeyHex);
	const { pdsUrl, plcUrl, serviceUrl } = LOCAL_IDENTITY_CONFIG;

	// 2. PDS, account and DID entries on the ports the local coordinator and demo expect
	//    (LOCAL_IDENTITY_CONFIG), with --demo-pds a second PDS for the demo's accounts; a failed
	//    publish stops them again
	const withDemoPds = process.argv.includes("--demo-pds");
	const local = await startLocalHivemindPds(accountPassword, {
		pdsPort: Number(new URL(pdsUrl).port),
		plcPort: Number(new URL(plcUrl).port),
		...(withDemoPds ? { demoPdsPort: LOCAL_DEMO_PDS_PORT } : {}),
	});
	try {
		await local.publishCoordinatorIdentity(attestationKey.did(), serviceUrl);
	} catch (error) {
		await local.close();
		throw error;
	}

	// 3. What the coordinator's identity config needs to point at this PDS
	if (local.dbPool) {
		console.log(DB_POOL_NOTE);
	}
	console.log(`PDS:         ${local.pdsUrl}`);
	if (local.demoPdsUrl !== undefined) {
		console.log(
			`Demo PDS:    ${local.demoPdsUrl} (handles .${LOCAL_DEMO_HANDLE_DOMAIN}; the coordinator follows its firehose with --config, runtime.moreFirehoseUrls)`,
		);
	}
	console.log(`PLC:         ${local.plcUrl}`);
	console.log(
		`Coordinator: ${local.coordinatorDid} (${LOCAL_COORDINATOR_HANDLE})`,
	);
	console.log(`Service:     ${serviceUrl} (#hivemind_coordinator)`);
	console.log(`Attestation: ${attestationKey.did()} (#hivemind_attestation)`);
	console.log("Next: npm run coordinator -- --local (README, On a local PDS)");
	process.once("SIGINT", () => {
		local.close().then(() => process.exit(0));
	});
}

if (
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	runFromCommandLine().catch((error) => {
		console.error(error);
		process.exit(1);
	});
}
