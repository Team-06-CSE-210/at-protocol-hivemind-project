import { pathToFileURL } from "node:url";
import { AtpAgent } from "@atproto/api";
import type {
	Did,
	SpaceRef,
} from "../../core/protocol/interfaces/internal/types.js";
import { requestIntakeSpaceRef } from "../../core/protocol/protocol_config/space_definition.js";
import { ACCOUNT_PREFIX } from "./crowd.js";
import {
	coordinatorDidOf,
	DEMO_PASSWORD_VARIABLE,
	DemoSetupError,
	isUnknownAccount,
	pdsTargetOf,
} from "./demo_connection.js";

// Clears the requests the demo's riders left in the request intake of a PDS (ADR-026). A request
// stays in the intake after its ride, and the coordinator and the demo runner read the whole
// intake at every start: after a run with a large crowd that is thousands of records. The runner
// clears the riders it uses when it starts; this clears the others too. Each rider deletes
// its own (com.atproto.space.clearRecords), which is all a requester may do there. The
// coordinator's tasks are left as they are: in a check on a local PDS, rides under way ended as
// they do at any restart of the runner (ADR-024), not by this.
//
//   node dist/demo/autonomous_taxi/clear_requests.js --network <local | config file> --crowd <n>
//
// clears demo-rider and demo-crowd-1 to demo-crowd-<n>. Run it while the demo runner is stopped,
// so that no rider writes while its records are cleared. Accounts that do not exist are skipped.
// Used by: the command line (deploy/_deploy.md, Stop, update, back up)

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The rider of the page's first person (config/scenario.json)
const RIDER_ACCOUNT = "demo-rider";
// Riders cleared at the same time: each is a login and one write on the PDS
const AT_ONCE = 8;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Clearing
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface ClearedRequests {
	// Riders whose records in the intake were deleted (also those that had none)
	cleared: number;
	// Accounts that do not exist on the PDS, or have another password
	missing: number;
	// Riders whose records could not be deleted, each with the reason
	failed: string[];
}

// Delete every record the given accounts hold in the request intake of the coordinator
export async function clearRequests(
	pdsUrl: string,
	handleDomain: string,
	coordinator: Did,
	password: string,
	accounts: readonly string[],
): Promise<ClearedRequests> {
	const space = requestIntakeSpaceRef(coordinator);
	const result: ClearedRequests = { cleared: 0, missing: 0, failed: [] };
	const waiting = [...accounts];
	// AT_ONCE riders at a time, each taking the next account once it is done
	await Promise.all(
		Array.from({ length: AT_ONCE }, async () => {
			for (
				let account = waiting.shift();
				account !== undefined;
				account = waiting.shift()
			) {
				const outcome = await clearRider(
					pdsUrl,
					`${account}.${handleDomain}`,
					password,
					space,
				);
				if (outcome === "cleared") {
					result.cleared++;
				} else if (outcome === "missing") {
					result.missing++;
				} else {
					result.failed.push(`${account}: ${outcome.reason}`);
				}
			}
		}),
	);
	return result;
}

// One rider: log in, delete its records in the space
async function clearRider(
	pdsUrl: string,
	handle: string,
	password: string,
	space: SpaceRef,
): Promise<"cleared" | "missing" | { reason: string }> {
	const agent = new AtpAgent({ service: pdsUrl });
	try {
		await agent.login({ identifier: handle, password });
	} catch (error) {
		if (isUnknownAccount(error)) {
			return "missing";
		}
		return { reason: error instanceof Error ? error.message : String(error) };
	}
	try {
		await agent.com.atproto.space.clearRecords({
			space,
			repo: agent.assertDid,
		});
		return "cleared";
	} catch (error) {
		return { reason: error instanceof Error ? error.message : String(error) };
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Command line
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

async function runFromCommandLine(): Promise<void> {
	const argumentAfter = (flag: string) => {
		const index = process.argv.indexOf(flag);
		return index === -1 ? undefined : process.argv[index + 1];
	};
	const network = argumentAfter("--network");
	const crowd = Number(argumentAfter("--crowd"));
	const password = process.env[DEMO_PASSWORD_VARIABLE];
	if (network === undefined || !Number.isInteger(crowd) || crowd < 0) {
		throw new DemoSetupError(
			"Usage: clear_requests.js --network <local | config file> --crowd <riders in the crowd>",
		);
	}
	if (password === undefined || password === "") {
		throw new DemoSetupError(
			`Set ${DEMO_PASSWORD_VARIABLE}: the password of the demo's accounts`,
		);
	}
	const target = await pdsTargetOf(network, {
		demoPds: process.argv.includes("--demo-pds"),
	});
	const { identity } = target.configs;
	const coordinator = await coordinatorDidOf(identity.pdsUrl, identity);
	const accounts = [
		RIDER_ACCOUNT,
		...Array.from(
			{ length: crowd },
			(_, index) => `${ACCOUNT_PREFIX}${index + 1}`,
		),
	];
	const { cleared, missing, failed } = await clearRequests(
		target.accountsPdsUrl ?? identity.pdsUrl,
		target.handleDomain,
		coordinator,
		password,
		accounts,
	);
	console.log(
		`Request intake cleared for ${cleared} riders; ${missing} accounts do not exist; ${failed.length} failed`,
	);
	for (const line of failed.slice(0, 10)) {
		console.log(`  ${line}`);
	}
	if (failed.length > 0) {
		process.exitCode = 1;
	}
}

if (
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	runFromCommandLine().catch((error) => {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	});
}
