import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AtpAgent } from "@atproto/api";
import {
	type DidCredentials,
	hivemindDidEntries,
	withHivemindEntries,
} from "../coordinator/authentication/did_document.js";
import type { IdentityConfig } from "../coordinator/config/identity_config.js";
import type { Did } from "../protocol/interfaces/internal/types.js";

// Publishing the coordinator's two DID entries (ADR-006) in its did:plc: #hivemind_attestation,
// the key agents check assignments against, and #hivemind_coordinator, where PDSes ask who may
// write to a managed space. The coordinator's PDS signs the PLC operation with its rotation key
// once it is given the token it sent to the account's email address.
// Used by: start_local.ts (the token from dev-env's database), scripts/set_up_coordinator.ts (the
// token from the deployed PDS's data directory, or from the email)

// Where an email token comes from: the account's mailbox, or the PDS's own database
export type EmailTokenSource = () => Promise<string>;

// The token that authorizes the PLC operation. Each request replaces the account's earlier token,
// so a token the PDS mailed after an earlier request (requestPlcOperationToken) is used as it is;
// a source that can read the token (the PDS's database) is read after a new request.
export type PlcOperationToken =
	| { mailed: string }
	| { readAfterRequest: EmailTokenSource };

// Ask the PDS to mail the account a token for a PLC operation; it replaces any earlier one
export async function requestPlcOperationToken(agent: AtpAgent): Promise<void> {
	await agent.com.atproto.identity.requestPlcOperationSignature();
}

// Add the entries to the did:plc of the logged-in coordinator account. What the PDS keeps for
// the account (its signing key, the #atproto_pds service) is passed along, since a PLC update
// replaces the whole lists.
export async function publishCoordinatorIdentity(
	agent: AtpAgent,
	identity: Pick<
		IdentityConfig,
		"serviceUrl" | "serviceFragment" | "attestationKeyFragment"
	>,
	attestationDidKey: string,
	plcToken: PlcOperationToken,
): Promise<void> {
	// 1. What the PDS maintains for the account, plus ours
	const { data: recommended } =
		await agent.com.atproto.identity.getRecommendedDidCredentials();
	const credentials = withHivemindEntries(
		recommended as DidCredentials,
		hivemindDidEntries(identity as IdentityConfig, attestationDidKey),
	);

	// 2. The token that authorizes the operation: mailed earlier, or requested and read now
	let token: string;
	if ("mailed" in plcToken) {
		token = plcToken.mailed;
	} else {
		await requestPlcOperationToken(agent);
		token = await plcToken.readAfterRequest();
	}

	// 3. The PDS signs with its rotation key, the PLC directory applies the operation
	const { data } = await agent.com.atproto.identity.signPlcOperation({
		token,
		...credentials,
	});
	await agent.com.atproto.identity.submitPlcOperation({
		operation: data.operation,
	});
}

// The latest PLC-operation token the PDS issued for an account, read from the account database in
// its data directory (PDS_DATA_DIRECTORY/account.sqlite), for a PDS that sends no email. Only the
// PDS's administrator has that directory.
export function emailTokenFromPdsData(
	dataDirectory: string,
	did: Did,
): EmailTokenSource {
	return async () => {
		const database = new DatabaseSync(
			path.join(dataDirectory, "account.sqlite"),
			{ readOnly: true },
		);
		try {
			const row = database
				.prepare(
					"SELECT token FROM email_token WHERE did = ? AND purpose = 'plc_operation' ORDER BY requestedAt DESC LIMIT 1",
				)
				.get(did) as { token: string } | undefined;
			if (row === undefined) {
				throw new Error(
					`No PLC operation token for ${did} in ${dataDirectory}/account.sqlite`,
				);
			}
			return row.token;
		} finally {
			database.close();
		}
	};
}
