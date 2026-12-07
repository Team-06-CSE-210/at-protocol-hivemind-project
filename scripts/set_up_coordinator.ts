/*
 * Sets up the coordinator's account on a deployed Hivemind PDS, once (deploy/_deploy.md, ADR-011).
 *
 * 1. Logs in as the coordinator (identity.accountIdentifier of the config file), or creates the
 *    account with an invite code from the PDS admin; the PDS gives it a did:plc.
 * 2. Checks its DID document and, if an entry is missing or stale, publishes #hivemind_attestation
 *    and #hivemind_coordinator with a PLC operation (core/hivemind_pds/coordinator_identity.ts).
 *    The operation needs a token the PDS sends to the account's email. With --pds-data the script
 *    requests it and reads it from the PDS's data directory. Without a token source it requests
 *    one and stops; run it again with the mailed token (--token). Each request replaces the
 *    previous token, so --token does not request a new one.
 * 3. Checks the document again, as the coordinator does at every start.
 *
 * Secrets from the environment only: HIVEMIND_ACCOUNT_PASSWORD and HIVEMIND_ATTESTATION_KEY (the
 * coordinator's), PDS_ADMIN_PASSWORD (only to create the account).
 *
 * Run with: npm run build && node dist/scripts/set_up_coordinator.js --config deploy/hivemind.json \
 *   [--pds-data <PDS data directory> | --token <token from the email>] [--email <address>]
 */
import { AtpAgent } from "@atproto/api";
import { P256Keypair } from "@atproto/crypto";
import { identityProblems } from "../core/coordinator/authentication/did_document.js";
import { readSecrets } from "../core/coordinator/library/environment.js";
import { coordinatorConfigsFromArguments } from "../core/coordinator/main.js";
import {
	emailTokenFromPdsData,
	publishCoordinatorIdentity,
	requestPlcOperationToken,
} from "../core/hivemind_pds/coordinator_identity.js";
import { createInviteCodes } from "../core/hivemind_pds/invites.js";
import { DEFAULT_PDS_CONFIG } from "../core/hivemind_pds/pds_config.js";
import { identityResolverFor } from "../core/protocol/communication/network/identity_resolver.js";
import type { Did } from "../core/protocol/interfaces/internal/types.js";

const USAGE =
	"Usage: set_up_coordinator.js --config <file> [--pds-data <dir> | --token <token>] [--email <address>]";

// The flags and their values, all checked before anything is written: a flag without its value
// or an unknown argument stops the script (as the coordinator's own command line does)
function parseArguments(args: readonly string[]): Map<string, string> {
	const flags = new Map<string, string>();
	for (let index = 0; index < args.length; index++) {
		const flag = args[index];
		if (!["--config", "--pds-data", "--token", "--email"].includes(flag)) {
			throw new Error(`Unknown argument: ${flag}. ${USAGE}`);
		}
		const value = args[++index];
		if (value === undefined || value.startsWith("--")) {
			throw new Error(`${flag} needs a value. ${USAGE}`);
		}
		flags.set(flag, value);
	}
	return flags;
}

const flags = parseArguments(process.argv.slice(2));
const configFile = flags.get("--config");
const pdsData = flags.get("--pds-data");
const token = flags.get("--token");
if (
	configFile === undefined ||
	(pdsData !== undefined && token !== undefined)
) {
	throw new Error(USAGE);
}
const configs = await coordinatorConfigsFromArguments(["--config", configFile]);
const { identity } = configs;
const { accountPassword, attestationKeyHex } = readSecrets(configs.environment);
const attestationDidKey = (await P256Keypair.import(attestationKeyHex)).did();

// 1. The account: logged in, or created with a fresh invite code
const agent = new AtpAgent({ service: identity.pdsUrl });
try {
	await agent.login({
		identifier: identity.accountIdentifier,
		password: accountPassword,
	});
	console.log(
		`Logged in as ${identity.accountIdentifier} (${agent.assertDid})`,
	);
} catch (error) {
	if ((error as { error?: string }).error !== "AuthenticationRequired") {
		throw error;
	}
	// Without --pds-data the token comes by mail, to the address the account is created with; a
	// later run logs in and cannot change it, so a made-up default would lose every token
	const email = flags.get("--email");
	if (pdsData === undefined && email === undefined) {
		throw new Error(
			`Creating ${identity.accountIdentifier} for a mailed token needs --email <address>, where the PDS sends it. ${USAGE}`,
		);
	}
	const { data } = await agent.com.atproto.server.describeServer();
	const [inviteCode] = data.inviteCodeRequired
		? await createInviteCodes(identity.pdsUrl, DEFAULT_PDS_CONFIG, {
				codeCount: 1,
				useCount: 1,
			})
		: [undefined];
	await agent.createAccount({
		handle: identity.accountIdentifier,
		email: email ?? "coordinator@example.com",
		password: accountPassword,
		inviteCode,
	});
	console.log(`Created ${identity.accountIdentifier} (${agent.assertDid})`);
}
const coordinator = agent.assertDid as Did;

// 2. The DID entries, if the published document lacks them
const didResolver = identityResolverFor(identity.plcUrl);
const problemsNow = async () =>
	identityProblems(
		await didResolver.did.resolve(coordinator, true),
		identity,
		attestationDidKey,
	);
const before = await problemsNow();
if (before.length === 0) {
	console.log("The DID document already carries both entries.");
} else if (pdsData === undefined && token === undefined) {
	await requestPlcOperationToken(agent);
	console.log(
		`The DID document needs its entries (${before.join("; ")}). The PDS mailed a token to the account's email; run again with --token <token>.`,
	);
	process.exit(0);
} else {
	console.log(`Publishing the DID entries: ${before.join("; ")}`);
	await publishCoordinatorIdentity(
		agent,
		identity,
		attestationDidKey,
		token !== undefined
			? { mailed: token }
			: {
					readAfterRequest: emailTokenFromPdsData(
						pdsData as string,
						coordinator,
					),
				},
	);
}

// 3. What the coordinator checks at every start
const after = await problemsNow();
if (after.length > 0) {
	throw new Error(`The DID document is still not right: ${after.join("; ")}`);
}
console.log(`Coordinator ${coordinator}`);
console.log(`  #hivemind_coordinator: ${identity.serviceUrl}`);
console.log(`  #hivemind_attestation: ${attestationDidKey}`);
console.log("Next: start the coordinator (deploy/_deploy.md)");
