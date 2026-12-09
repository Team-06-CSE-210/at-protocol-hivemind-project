import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { AtpAgent } from "@atproto/api";
import { type DidDocument, MemoryCache } from "@atproto/identity";
import { logInCoordinator } from "../../core/coordinator/authentication/account_session.js";
import { attestationKeyId } from "../../core/coordinator/authentication/did_document.js";
import { systemClock } from "../../core/coordinator/library/clock.js";
import {
	type CoordinatorConfigs,
	coordinatorConfigsFromArguments,
	DEFAULT_COORDINATOR_CONFIGS,
	firehosesOf,
	LOCAL_COORDINATOR_CONFIGS,
	startInMemoryCoordinator,
} from "../../core/coordinator/main.js";
import { ProtocolObserver } from "../../core/coordinator/runtime/protocol_observer.js";
import { createInviteCodes } from "../../core/hivemind_pds/invites.js";
import {
	DEFAULT_PDS_CONFIG,
	LOCAL_DEMO_HANDLE_DOMAIN,
	LOCAL_DEMO_PDS_PORT,
} from "../../core/hivemind_pds/pds_config.js";
import { LocalSimGateway } from "../../core/protocol/communication/in_memory/at_gateway_localsim.js";
import { AtProtocolNetwork } from "../../core/protocol/communication/in_memory/at_protocol_network.js";
import { PdsGateway } from "../../core/protocol/communication/network/at_gateway_pds.js";
import { identityResolverFor } from "../../core/protocol/communication/network/identity_resolver.js";
import { startSpaceNotificationServer } from "../../core/protocol/communication/network/space_notification_server.js";
import {
	SpaceNotificationReceiver,
	SpaceSync,
} from "../../core/protocol/communication/network/space_sync.js";
import type { AtprotoGateway } from "../../core/protocol/interfaces/internal/atproto_gateway.js";
import type { AttestationVerifier } from "../../core/protocol/interfaces/internal/attestation.js";
import type { ProtocolLogEntry } from "../../core/protocol/interfaces/internal/protocol_log.js";
import type {
	AtUri,
	Did,
} from "../../core/protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../../core/protocol/protocol_config/coordinator_service.js";
import { feedSpaceRef } from "../../core/protocol/protocol_config/space_definition.js";
import { DidAttestationVerifier } from "../../hivemind_sdk/attestation_verifier.js";
import type { DemoConfig } from "./config/demo_config.js";

// Where the demo's participants act: the in-memory network, with the coordinator in this process,
// or a PDS, local (start_local.ts) or deployed, whose coordinator runs as its own process
// (npm run coordinator). demo_network.ts onboards the participants the same way on either.
// Used by: run_demo.ts, demo_network.ts, tests/e2e/

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The coordinator on the in-memory network, which resolves no DIDs, so any DID works
const MEMORY_COORDINATOR: Did = "did:plc:demo-coordinator";

// Password of every demo account on a PDS; environment only, like the coordinator's secrets
export const DEMO_PASSWORD_VARIABLE = "HIVEMIND_DEMO_PASSWORD";
// An invite code for a PDS that requires one, if PDS_ADMIN_PASSWORD is not at hand
export const DEMO_INVITE_CODE_VARIABLE = "HIVEMIND_DEMO_INVITE_CODE";
// Uses of an invite code the runner makes with PDS_ADMIN_PASSWORD: the next accounts it creates,
// the demo's own at its default size and those of the people who sign in
const INVITE_CODE_USES = 50;
// Waits before deleting an account again, after the PDS could not be reached or answered with a
// server error: three tries within about four seconds, so a stopping runner still gets them all
// done (deploy/docker-compose.yml, stop_grace_period)
const DELETE_RETRY_DELAYS_MS = [1_000, 3_000];
// The coordinator's procedure for its network timings (ADR-020)
const SET_TIMING_SCALE = "com.hivemind-network.coordinator.setTimingScale";

// The local PDS of start_local.ts serves handles under .test
const LOCAL_HANDLE_DOMAIN = "test";

// The local PDS runs in dev mode, so it calls back the runner on this machine; {port} is the port
// the runner's notification endpoint listens on (DemoConfig.spaceNotifyPort)
const LOCAL_SPACE_NOTIFY_URL = "http://localhost:{port}";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Connection
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface ConnectionHooks {
	// The coordinator's protocol log, from before the first record is written
	onProtocolLog(entry: ProtocolLogEntry): void;
	// Failures in background work: coordinator, observer, gateways
	onError(error: unknown): void;
	// Something the person running the demo should know, e.g. that there is no protocol log
	onNote?(note: string): void;
}

export interface Participant {
	did: Did;
	gateway: AtprotoGateway;
}

export interface DemoConnection {
	// The coordinator every participant uses
	coordinator: Did;
	// Log a demo account in, e.g. "demo-rider", and give it its own gateway; on a PDS an account
	// that does not exist yet is created first
	participant(name: string): Promise<Participant>;
	// Delete a demo account no one needs any more (a person's rider once their session ends). On a
	// PDS only with PDS_ADMIN_PASSWORD; without it the account stays. Whether it was deleted
	removeParticipant(did: Did): Promise<boolean>;
	// Checks the taxis' assignments against the coordinator's attestation key
	verifier: AttestationVerifier;
	// Whether a protocol observer runs, so that onProtocolLog sees every step; on a PDS only with
	// the coordinator's password
	observing: boolean;
	// Wait between two looks at a space that refuses for now (a feed space being created) or
	// could not be reached
	retryMs: number;
	// The coordinator's assignment rounds (ADR-012): its tasks.assignmentIntervalMs; 0 without
	// rounds. In memory the demo's own, on a PDS the deployment config's
	assignmentIntervalMs: number;
	// Stretch the coordinator's network timings to percent of the configured ones (ADR-020), as
	// its own account; resolves with the interval of the rounds from now on. On a PDS only with
	// the coordinator's password
	setTimingScale?(percent: number): Promise<number>;
	// Wait until the coordinator has indexed a declared feed, as far as this side can see it;
	// rejects with a DemoSetupError once that takes longer than the observer tries a space
	whenFeedIndexed(feed: AtUri): Promise<void>;
	// Record an operator's payment, where there is a stand-in for the payment service; a
	// coordinator on a PDS takes operators without payment (BillingConfig.paymentRequired)
	recordPayment?(operator: Did): Promise<void>;
	// Report a failed payment of an operator's subscription, with the same stand-in: the
	// coordinator suspends the operator, and with it its agents, until a payment is recorded
	failPayment?(operator: Did): Promise<void>;
	// Stop what this side runs: the in-memory coordinator, the observer
	stop(): Promise<void>;
}

// * * * * * * * * * * * * * * * * * *
// In memory
// * * * * * * * * * * * * * * * * * *

// The coordinator with the services main() uses and its protocol observer, in this process. The
// demo shows the records themselves, and retries task spaces quickly so the timings stay close.
export async function connectInMemory(
	config: DemoConfig,
	hooks: ConnectionHooks,
): Promise<DemoConnection> {
	const network = new AtProtocolNetwork();
	const coordinator = await startInMemoryCoordinator(
		network,
		MEMORY_COORDINATOR,
		{ onError: hooks.onError, onProtocolLog: hooks.onProtocolLog },
		{
			...DEFAULT_COORDINATOR_CONFIGS,
			tasks: {
				...DEFAULT_COORDINATOR_CONFIGS.tasks,
				assignmentIntervalMs: config.assignmentIntervalMs,
			},
			observer: {
				...DEFAULT_COORDINATOR_CONFIGS.observer,
				includeRecords: true,
				spaceRetryMs: config.observerRetryMs,
			},
		},
	);

	// The coordinator's DID document as a PLC directory would serve it: this network resolves none
	const document: DidDocument = {
		id: coordinator.did,
		verificationMethod: [
			{
				id: attestationKeyId(
					coordinator.did,
					DEFAULT_COORDINATOR_CONFIGS.identity,
				),
				type: "Multikey",
				controller: coordinator.did,
				publicKeyMultibase: coordinator.attestationDidKey.slice(
					"did:key:".length,
				),
			},
		],
	};
	return {
		coordinator: coordinator.did,
		participant: async (name) => {
			const did = `did:plc:${name}` as Did;
			return { did, gateway: new LocalSimGateway(network, did) };
		},
		// Nothing to delete: an account here is only its DID
		removeParticipant: async () => true,
		verifier: new DidAttestationVerifier({
			resolveDidDocument: async (did) =>
				did === coordinator.did ? document : null,
		}),
		observing: true,
		retryMs: config.accessRetryMs,
		assignmentIntervalMs: config.assignmentIntervalMs,
		setTimingScale: async (percent) =>
			(
				await coordinator.running.api.setTimingScale(coordinator.did, {
					percent,
				})
			).assignmentIntervalMs,
		// Firehose deliveries arrive on a later turn of the event loop; then the observer follows
		// the feed space, so a ride started right away is observed from its first dispatch
		whenFeedIndexed: async (feed) => {
			await sleep(0);
			await coordinator.running.indexer.settled();
			await coordinator.observer?.whenFollowing(
				await feedSpaceRef(coordinator.did, feed),
			);
		},
		// STAND-IN for the payment service (services/payment_service/, later)
		recordPayment: async (operator) => {
			await coordinator.running.billing.applyPaymentEvent(
				operator,
				"paymentSucceeded",
			);
		},
		failPayment: async (operator) => {
			await coordinator.running.billing.applyPaymentEvent(
				operator,
				"paymentFailed",
			);
		},
		stop: () => coordinator.stop(),
	};
}

// * * * * * * * * * * * * * * * * * *
// On a PDS
// * * * * * * * * * * * * * * * * * *

export interface PdsTarget {
	// The coordinator's settings: where its PDS, PLC directory and firehose are, and its account
	configs: CoordinatorConfigs;
	// Handles of the demo's accounts end in it: "test" on the local PDS ("test2" on the local demo
	// PDS), the host name of the PDS they live on in a deployment
	handleDomain: string;
	// The PDS the demo's accounts live on, if not the coordinator's: a PDS of their own (ADR-019),
	// locally start_local.ts --demo-pds, in a deployment's config "demo.pdsUrl"
	accountsPdsUrl?: string;
	// Where the space host reaches the runner's notification endpoint (DemoConfig.spaceNotifyPort),
	// so the demo's accounts follow spaces by push (ADR-016); {port} stands for the port it
	// listens on. Without one they poll every DemoConfig.pdsPollIntervalMs. Not in the deployment's
	// config: only the runner on the server can be reached (run_demo.ts --space-notify-url)
	spaceNotifyUrl?: string;
	// Whether the protocol log reads the offer intake, every answer (the default). With a crowd
	// the runner leaves it out (ObserverConfig.followOfferIntake): each answer would be read once
	// more than the coordinator reads it, and the page shows the answers of its own rider only
	followOfferIntake?: boolean;
}

export class DemoSetupError extends Error {}

// The target of --network: "local" for start_local.ts (with demoPds, the demo's accounts on its
// second PDS, start_local.ts --demo-pds), or the path of a deployment's config file, the one the
// coordinator runs with (main.js --config), whose "demo" section names the handles and, if the
// demo's accounts live on a PDS of their own, its URL (ADR-019)
export async function pdsTargetOf(
	network: string,
	{ demoPds = false }: { demoPds?: boolean } = {},
): Promise<PdsTarget> {
	if (network === "local") {
		return {
			configs: LOCAL_COORDINATOR_CONFIGS,
			spaceNotifyUrl: LOCAL_SPACE_NOTIFY_URL,
			...(demoPds
				? {
						handleDomain: LOCAL_DEMO_HANDLE_DOMAIN,
						accountsPdsUrl: `http://localhost:${LOCAL_DEMO_PDS_PORT}`,
					}
				: { handleDomain: LOCAL_HANDLE_DOMAIN }),
		};
	}
	const configs = await coordinatorConfigsFromArguments(["--config", network]);
	const { demo } = JSON.parse(await readFile(network, "utf8")) as {
		demo?: { handleDomain?: unknown; pdsUrl?: unknown };
	};
	if (typeof demo?.handleDomain !== "string" || demo.handleDomain === "") {
		throw new DemoSetupError(
			`${network}: "demo.handleDomain" must name the domain of the demo accounts' handles`,
		);
	}
	if (
		demo.pdsUrl !== undefined &&
		(typeof demo.pdsUrl !== "string" || !URL.canParse(demo.pdsUrl))
	) {
		throw new DemoSetupError(
			`${network}: "demo.pdsUrl", if set, must be the URL of the PDS the demo's accounts live on`,
		);
	}
	return {
		configs,
		handleDomain: demo.handleDomain,
		...(demo.pdsUrl === undefined ? {} : { accountsPdsUrl: demo.pdsUrl }),
	};
}

// The participants log in to accounts on the PDS; the coordinator runs elsewhere. With the
// coordinator's password at hand, an observer reads every space as the coordinator does and
// streams the protocol log; without it the demo shows only its own calls.
export async function connectToPds(
	target: PdsTarget,
	config: DemoConfig,
	hooks: ConnectionHooks,
	environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<DemoConnection> {
	const { identity, runtime, observer: observerConfig } = target.configs;
	const didResolver = identityResolverFor(identity.plcUrl, new MemoryCache());
	// Where the demo's accounts live, and every firehose with records the protocol log needs: the
	// coordinator's, which name the accounts' PDS if it has one of its own (ADR-019); else, as
	// locally with --demo-pds, that PDS's own
	const accountsPdsUrl = target.accountsPdsUrl ?? identity.pdsUrl;
	const firehoses =
		target.accountsPdsUrl === undefined ||
		(runtime.moreFirehoseUrls ?? []).length > 0
			? firehosesOf(runtime)
			: [...firehosesOf(runtime), firehoseUrlOf(target.accountsPdsUrl)];

	// 0. Push (ADR-016): one SpaceSync for every account of the runner, so each change of a space
	//    is read once however many of them follow it; the PDS calls the notification endpoint.
	//    Without a URL for it, every account polls every space it follows
	const following = await followSpacesBy(target, config, hooks);
	const spaceAccess = {
		...(following.sync === undefined ? {} : { sync: following.sync }),
		pollIntervalMs: config.pdsPollIntervalMs,
	};

	// 1. The coordinator, from its handle; its own process must be running
	const coordinator = await coordinatorDidOf(identity.pdsUrl, identity);

	// 2. The demo accounts' password
	const password = environment[DEMO_PASSWORD_VARIABLE];
	if (password === undefined || password === "") {
		throw new DemoSetupError(
			`Set ${DEMO_PASSWORD_VARIABLE} (e.g. in .env): the password of the demo's accounts on ${accountsPdsUrl}`,
		);
	}

	// 3. The protocol log, if the coordinator's password is at hand: a gateway of its own without
	//    a revision store, so it reads every space from the start (as main.js --log does)
	let observer: ProtocolObserver | undefined;
	// The coordinator's own account, which also sets its timings (ADR-020)
	let asCoordinator: PdsGateway | undefined;
	const coordinatorPassword =
		environment[target.configs.environment.accountPasswordVariable];
	if (coordinatorPassword !== undefined && coordinatorPassword !== "") {
		const agent = await logInCoordinator(identity, coordinatorPassword);
		asCoordinator = new PdsGateway({
			agent,
			didResolver,
			firehoseService: firehoses,
			...spaceAccess,
			onError: hooks.onError,
		});
		observer = new ProtocolObserver(
			{
				gateway: asCoordinator,
				coordinator,
				clock: systemClock,
				onEntry: hooks.onProtocolLog,
				onError: hooks.onError,
			},
			{
				...observerConfig,
				includeRecords: true,
				spaceRetryMs: config.networkRetryMs,
				followOfferIntake: target.followOfferIntake ?? true,
			},
		);
		await observer.start();
	} else {
		hooks.onNote?.(
			`No protocol log: ${target.configs.environment.accountPasswordVariable} is not set, so only the demo's own calls are shown`,
		);
	}

	// 4. Accounts: logged in, or created with an invite code if the PDS wants one. A code made
	//    here has INVITE_CODE_USES uses; a large demo (--taxis, --crowd) gets the next once they
	//    are spent. Counted before the call, so accounts set up at once share a code correctly. A
	//    code that could not be made is not kept: the next account asks for one again
	let invite:
		| { code: Promise<string | undefined>; usesLeft: number }
		| undefined;
	const inviteCode = () => {
		if (invite === undefined || invite.usesLeft === 0) {
			const asked = {
				code: inviteCodeFor(accountsPdsUrl, environment),
				usesLeft: INVITE_CODE_USES,
			};
			asked.code.catch(() => {
				if (invite === asked) {
					invite = undefined;
				}
			});
			invite = asked;
		}
		invite.usesLeft--;
		return invite.code;
	};
	const participant = async (name: string): Promise<Participant> => {
		const handle = `${name}.${target.handleDomain}`;
		const agent = new AtpAgent({ service: accountsPdsUrl });
		try {
			await agent.login({ identifier: handle, password });
		} catch (error) {
			if (!isUnknownAccount(error)) {
				throw error;
			}
			const code = inviteCode();
			try {
				await agent.createAccount({
					handle,
					email: `${name}@example.com`,
					password,
					inviteCode: await code,
				});
			} catch (createError) {
				throw new DemoSetupError(
					`Could not log in to or create ${handle}: ${errorMessage(createError)}. An existing account needs ${DEMO_PASSWORD_VARIABLE} as its password; a PDS that requires invites needs ${DEMO_INVITE_CODE_VARIABLE} or ${DEFAULT_PDS_CONFIG.adminPasswordVariable}`,
				);
			}
		}
		return {
			did: agent.assertDid,
			gateway: new PdsGateway({
				agent,
				didResolver,
				...spaceAccess,
				onError: hooks.onError,
			}),
		};
	};

	// An account deleted by the PDS admin (com.atproto.admin.deleteAccount), tried again after
	// DELETE_RETRY_DELAYS_MS while the PDS cannot be reached or answers with a server error; a
	// refusal (4xx) is final
	const adminPassword = environment[DEFAULT_PDS_CONFIG.adminPasswordVariable];
	const removeParticipant = async (did: Did): Promise<boolean> => {
		if (adminPassword === undefined || adminPassword === "") {
			return false;
		}
		const credentials = Buffer.from(`admin:${adminPassword}`).toString(
			"base64",
		);
		let failure: unknown;
		for (const delayMs of [0, ...DELETE_RETRY_DELAYS_MS]) {
			await new Promise((resolve) => setTimeout(resolve, delayMs));
			let response: Response;
			try {
				response = await fetch(
					`${accountsPdsUrl}/xrpc/com.atproto.admin.deleteAccount`,
					{
						method: "POST",
						headers: {
							authorization: `Basic ${credentials}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({ did }),
					},
				);
			} catch (error) {
				failure = error;
				continue;
			}
			if (response.ok) {
				return true;
			}
			failure = new Error(
				`Deleting ${did} failed: ${response.status} ${await response.text()}`,
			);
			if (response.status < 500) {
				break;
			}
		}
		throw failure;
	};

	return {
		coordinator,
		participant,
		removeParticipant,
		verifier: new DidAttestationVerifier({
			resolveDidDocument: (did, forceRefresh) =>
				didResolver.did.resolve(did, forceRefresh),
		}),
		observing: observer !== undefined,
		retryMs: config.networkRetryMs,
		assignmentIntervalMs: target.configs.tasks.assignmentIntervalMs,
		...(asCoordinator === undefined
			? {}
			: {
					setTimingScale: async (percent: number) => {
						const output = (await (asCoordinator as PdsGateway).callProcedure(
							coordinatorServiceId(coordinator),
							SET_TIMING_SCALE,
							{ percent },
						)) as { assignmentIntervalMs?: unknown };
						if (typeof output?.assignmentIntervalMs !== "number") {
							throw new Error(
								`${SET_TIMING_SCALE} answered without an interval`,
							);
						}
						return output.assignmentIntervalMs;
					},
				}),
		// Only the observer can see the feed space; without it the taxis try their feeds again.
		// The observer follows a feed once it sees the declaration on the firehose, which it might
		// miss, so the wait is bounded like the observer's own tries at a space
		whenFeedIndexed: async (feed) => {
			if (observer === undefined) {
				return;
			}
			const followed = observer.whenFollowing(
				await feedSpaceRef(coordinator, feed),
			);
			const waitMs = observerConfig.spaceTimeoutMs;
			let timer: NodeJS.Timeout | undefined;
			const expired = new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new DemoSetupError(
								`The coordinator's feed space for ${feed} did not open within ${waitMs / 1000} s. Is the coordinator running on this PDS?`,
							),
						),
					waitMs,
				);
			});
			try {
				await Promise.race([followed, expired]);
			} finally {
				clearTimeout(timer);
			}
		},
		stop: async () => {
			observer?.stop();
			await following.stop();
		},
	};
}

// The runner's SpaceSync and the endpoint the PDS calls it at, if the target names a URL for it
async function followSpacesBy(
	target: PdsTarget,
	config: DemoConfig,
	hooks: ConnectionHooks,
): Promise<{ sync?: SpaceSync; stop(): Promise<void> }> {
	if (target.spaceNotifyUrl === undefined) {
		hooks.onNote?.(
			`No --space-notify-url: the demo's accounts poll their spaces every ${config.pdsPollIntervalMs} ms`,
		);
		return { stop: async () => {} };
	}
	const notifications = new SpaceNotificationReceiver();
	const server = await startSpaceNotificationServer(
		notifications,
		config.spaceNotifyPort,
	);
	const sync = new SpaceSync({
		endpoint: target.spaceNotifyUrl.replace("{port}", String(server.port)),
		notifications,
		resyncIntervalMs: config.spaceResyncIntervalMs,
		onError: hooks.onError,
	});
	return {
		sync,
		stop: async () => {
			sync.stop();
			await server.close();
		},
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The coordinator's DID: its account identifier if that is a DID, otherwise its handle resolved
// by its PDS
async function coordinatorDidOf(
	pdsUrl: string,
	identity: CoordinatorConfigs["identity"],
): Promise<Did> {
	if (identity.accountIdentifier.startsWith("did:")) {
		return identity.accountIdentifier as Did;
	}
	try {
		const { data } = await new AtpAgent({
			service: pdsUrl,
		}).com.atproto.identity.resolveHandle({
			handle: identity.accountIdentifier,
		});
		return data.did as Did;
	} catch (error) {
		throw new DemoSetupError(
			`Could not resolve the coordinator ${identity.accountIdentifier} at ${pdsUrl}: ${errorMessage(error)}. Is the PDS running, with the coordinator's account?`,
		);
	}
}

// A login refused because the account is not there (or has another password)
function isUnknownAccount(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"error" in error &&
		error.error === "AuthenticationRequired"
	);
}

// The invite code for new demo accounts: a fresh one from the PDS admin if the PDS requires invites
// and its admin password is at hand, else the one in the environment. Every person who signs in
// gets an account of their own, so a code from the environment runs out; one the runner makes is
// followed by the next once its uses are spent. A code from the environment must allow one use
// per new account (twenty-four for the scenario's zone owners, operators, vehicles and rider).
async function inviteCodeFor(
	pdsUrl: string,
	environment: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
	const given = environment[DEMO_INVITE_CODE_VARIABLE];
	const adminPassword = environment[DEFAULT_PDS_CONFIG.adminPasswordVariable];
	const canMake = adminPassword !== undefined && adminPassword !== "";
	if (!canMake && given !== undefined && given !== "") {
		return given;
	}
	const { data } = await new AtpAgent({
		service: pdsUrl,
	}).com.atproto.server.describeServer();
	if (!data.inviteCodeRequired || !canMake) {
		return undefined;
	}
	// One code for the next INVITE_CODE_USES demo accounts
	const [code] = await createInviteCodes(
		pdsUrl,
		DEFAULT_PDS_CONFIG,
		{ codeCount: 1, useCount: INVITE_CODE_USES },
		environment,
	);
	return code;
}

// Waits until the PDS answers its health route. Says once what it waits for, and gives up after
// wait.limitMs with the last reason
export async function untilPdsAnswers(
	pdsUrl: string,
	wait: DemoConfig["pdsWait"],
	say: (line: string) => void = console.log,
): Promise<void> {
	const started = Date.now();
	let said = false;
	for (;;) {
		let reason: string;
		try {
			const response = await fetch(`${pdsUrl}/xrpc/_health`, {
				signal: AbortSignal.timeout(5_000),
			});
			if (response.ok) {
				return;
			}
			reason = `it answers ${response.status}`;
		} catch (error) {
			reason = errorMessage(error);
		}
		if (Date.now() - started >= wait.limitMs) {
			throw new DemoSetupError(
				`The PDS at ${pdsUrl} did not answer within ${Math.round(wait.limitMs / 1000)} s: ${reason}`,
			);
		}
		if (!said) {
			say(`Waiting for the PDS at ${pdsUrl}: ${reason}`);
			said = true;
		}
		await new Promise((resolve) => setTimeout(resolve, wait.retryMs));
	}
}

// An error's message with its cause: fetch says only "fetch failed" and keeps the reason (the
// connection refused, reset, a name not found) in the cause
export function errorMessage(error: unknown): string {
	if (!(error instanceof Error)) {
		return String(error);
	}
	const { cause } = error;
	if (cause === undefined || cause === null) {
		return error.message;
	}
	const code =
		typeof cause === "object" &&
		"code" in cause &&
		typeof cause.code === "string"
			? `${cause.code}: `
			: "";
	return `${error.message} (${code}${cause instanceof Error ? cause.message : String(cause)})`;
}

// The firehose of a PDS: its subscribeRepos endpoint, over ws:// or wss://
function firehoseUrlOf(pdsUrl: string): string {
	const url = new URL(pdsUrl);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.origin;
}
