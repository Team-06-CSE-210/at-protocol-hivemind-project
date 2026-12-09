import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { P256Keypair } from "@atproto/crypto";
import { MemoryCache } from "@atproto/identity";
import { WeightedRanking } from "../../services/matching_service/weighted_ranking.js";
import { CoverageRouting } from "../../services/routing_service/coverage_routing.js";
import {
	type AtprotoSpacePolicies,
	AtprotoSpaces,
} from "../../services/space_service/atproto_spaces.js";
import {
	LocalSimGateway,
	LocalSimSpaceAuthority,
} from "../protocol/communication/in_memory/at_gateway_localsim.js";
import type { AtProtocolNetwork } from "../protocol/communication/in_memory/at_protocol_network.js";
import {
	installNativeCrypto,
	NATIVE_CRYPTO_NOTE,
} from "../protocol/communication/native_crypto.js";
import {
	PdsGateway,
	PdsSpaceAuthority,
} from "../protocol/communication/network/at_gateway_pds.js";
import { identityResolverFor } from "../protocol/communication/network/identity_resolver.js";
import {
	SpaceNotificationReceiver,
	SpaceSync,
} from "../protocol/communication/network/space_sync.js";
import type {
	AtprotoGateway,
	SpaceAuthority,
	SpacePolicy,
} from "../protocol/interfaces/internal/atproto_gateway.js";
import type { AttestationSigner } from "../protocol/interfaces/internal/attestation.js";
import type { CoordinatorApi } from "../protocol/interfaces/internal/coordinator_api.js";
import type { MatchingEngine } from "../protocol/interfaces/internal/matching_engine.js";
import type { ProtocolLogEntry } from "../protocol/interfaces/internal/protocol_log.js";
import type { RequestRouter } from "../protocol/interfaces/internal/request_router.js";
import type { SpaceService } from "../protocol/interfaces/internal/space_service.js";
import type {
	CoordinatorStores,
	RevisionStore,
} from "../protocol/interfaces/internal/stores.js";
import type { Did } from "../protocol/interfaces/internal/types.js";
import {
	ATTESTATION_KEY_FRAGMENT,
	COORDINATOR_SERVICE_FRAGMENT,
	coordinatorServiceId,
} from "../protocol/protocol_config/coordinator_service.js";
import { logInCoordinator } from "./authentication/account_session.js";
import { P256AttestationSigner } from "./authentication/attestation_signer.js";
import {
	attestationKeyId,
	identityProblems,
	UnpublishedIdentityError,
} from "./authentication/did_document.js";
import {
	type BillingConfig,
	DEFAULT_BILLING_CONFIG,
} from "./config/billing_config.js";
import {
	type DataConfig,
	DEFAULT_DATA_CONFIG,
	LOCAL_DATA_CONFIG,
} from "./config/data_config.js";
import {
	DEFAULT_ENVIRONMENT_CONFIG,
	type EnvironmentConfig,
} from "./config/environment_config.js";
import {
	DEFAULT_IDENTITY_CONFIG,
	type IdentityConfig,
	LOCAL_IDENTITY_CONFIG,
} from "./config/identity_config.js";
import {
	DEFAULT_OBSERVER_CONFIG,
	type ObserverConfig,
} from "./config/observer_config.js";
import {
	DEFAULT_RUNTIME_CONFIG,
	LOCAL_RUNTIME_CONFIG,
	type RuntimeConfig,
} from "./config/runtime_config.js";
import {
	DEFAULT_TASKS_CONFIG,
	type TasksConfig,
} from "./config/tasks_config.js";
import { createMemoryStores } from "./data/memory_stores.js";
import { openSqliteStores } from "./data/sqlite_stores.js";
import { type Clock, systemClock } from "./library/clock.js";
import { readSecrets } from "./library/environment.js";
import { CoordinatorApiHandlers } from "./runtime/api_handlers.js";
import { BillingRuntime } from "./runtime/billing.js";
import {
	openProtocolLogFile,
	ProtocolObserver,
} from "./runtime/protocol_observer.js";
import { PublicIndexer } from "./runtime/public_indexer.js";
import { TaskRunner } from "./runtime/task_runner.js";
import {
	type RunningXrpcServer,
	startXrpcServer,
	toLocalSimService,
} from "./runtime/xrpc_server.js";

// Entry point of the coordinator. startCoordinator() wires the parts from what it is given;
// selectServices() picks the services; main() builds the real dependencies and starts it on the
// network, startInMemoryCoordinator() on the in-memory network (demo, tests).
// This is the only file that chooses implementations, and the only one that may import from
// services/ (see services/_services.md).

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Space policies with the placeholder {coordinator}, relative to the repository root, where the
// coordinator is started (README) (policy_types/_policy_types.md)
const POLICY_FOLDER = "core/protocol/type_definition/policy_types";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Configuration
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface CoordinatorConfigs {
	readonly identity: IdentityConfig;
	readonly tasks: TasksConfig;
	readonly billing: BillingConfig;
	readonly runtime: RuntimeConfig;
	readonly data: DataConfig;
	readonly environment: EnvironmentConfig;
	readonly observer: ObserverConfig;
}

export const DEFAULT_COORDINATOR_CONFIGS: CoordinatorConfigs = {
	identity: DEFAULT_IDENTITY_CONFIG,
	tasks: DEFAULT_TASKS_CONFIG,
	billing: DEFAULT_BILLING_CONFIG,
	runtime: DEFAULT_RUNTIME_CONFIG,
	data: DEFAULT_DATA_CONFIG,
	environment: DEFAULT_ENVIRONMENT_CONFIG,
	observer: DEFAULT_OBSERVER_CONFIG,
};

// The local Hivemind PDS of core/hivemind_pds/start_local.ts (README, On a local PDS). There is no
// payment service, so operators are active as soon as they register.
export const LOCAL_COORDINATOR_CONFIGS: CoordinatorConfigs = {
	...DEFAULT_COORDINATOR_CONFIGS,
	identity: LOCAL_IDENTITY_CONFIG,
	runtime: LOCAL_RUNTIME_CONFIG,
	data: LOCAL_DATA_CONFIG,
	billing: { ...DEFAULT_BILLING_CONFIG, paymentRequired: false },
};

// Sections a --config file may override, value by value. The environment section is left out:
// the names of the secret variables stay in code.
const FILE_SECTIONS = [
	"identity",
	"runtime",
	"data",
	"observer",
	"tasks",
	"billing",
] as const;

// Top-level keys of a --config file that belong to someone else: the demo runner's settings
const FOREIGN_SECTIONS = new Set(["demo"]);

// Settings without a default, and the type a file must give them
const OPTIONAL_SETTINGS: Readonly<
	Record<string, Readonly<Record<string, string>>>
> = {
	observer: { logFile: "string" },
	runtime: { spaceNotifyUrl: "string", moreFirehoseUrls: "object" },
	tasks: {
		refinementBudgetsPerMinute: "object",
		candidatesPerTaskType: "object",
		candidateBudgetsPerMinute: "object",
	},
};

// Settings whose values need more than the right type: what is wrong with a value, if anything
const VALUE_CHECKS: Readonly<
	Record<
		string,
		Readonly<Record<string, (value: unknown) => string | undefined>>
	>
> = {
	runtime: {
		followSpaces: (value) =>
			value === "push" || value === "poll"
				? undefined
				: 'must be "push" or "poll"',
		spaceNotifyUrl: (value) =>
			URL.canParse(value as string) ? undefined : "must be a URL",
		moreFirehoseUrls: (value) =>
			Array.isArray(value) &&
			value.every(
				(url) =>
					typeof url === "string" &&
					URL.canParse(url) &&
					/^wss?:$/.test(new URL(url).protocol),
			)
				? undefined
				: "must list ws:// or wss:// URLs",
	},
	tasks: {
		// Budgets per task type NSID (TasksConfig.refinementBudgetsPerMinute)
		refinementBudgetsPerMinute: (value) =>
			!Array.isArray(value) &&
			Object.values(value as object).every(
				(budget) =>
					typeof budget === "number" && Number.isFinite(budget) && budget >= 0,
			)
				? undefined
				: "must map task type NSIDs to budgets of 0 or more",
		// Pre-filtered dispatch (ADR-017)
		candidatesPerTaskType: (value) =>
			!Array.isArray(value) &&
			Object.values(value as object).every(
				(count) => Number.isInteger(count) && (count as number) >= 1,
			)
				? undefined
				: "must map task type NSIDs to whole numbers of 1 or more",
		candidateBudgetsPerMinute: (value) =>
			!Array.isArray(value) &&
			Object.values(value as object).every(
				(budget) =>
					typeof budget === "number" && Number.isFinite(budget) && budget >= 0,
			)
				? undefined
				: "must map task type NSIDs to budgets of 0 or more",
		candidatesPerTask: wholeNumberFrom(1),
		minCandidatesPerTask: wholeNumberFrom(1),
		searchBatches: wholeNumberFrom(1),
		searchGrowthFactor: (value) =>
			(value as number) >= 1 ? undefined : "must be 1 or more",
		minAnswerWindowRounds: (value) =>
			(value as number) >= 1 ? undefined : "must be 1 or more",
	},
};

// A value check: a whole number of at least `minimum`
function wholeNumberFrom(
	minimum: number,
): (value: unknown) => string | undefined {
	return (value) =>
		Number.isInteger(value) && (value as number) >= minimum
			? undefined
			: `must be a whole number of ${minimum} or more`;
}

// Names the protocol fixes for every coordinator (ADR-006): clients derive them from the DID, so
// a file may not change them
const PROTOCOL_SETTINGS: Readonly<
	Record<string, Readonly<Record<string, string>>>
> = {
	identity: {
		serviceFragment: COORDINATOR_SERVICE_FRAGMENT,
		attestationKeyFragment: ATTESTATION_KEY_FRAGMENT,
	},
};

export class ConfigFileError extends Error {}

// The configs main() runs with, from its command line:
//   --local          the local Hivemind PDS of start_local.ts
//   --config <file>  a JSON file whose sections override single values, e.g. a deployment on
//                    another domain (deploy/hivemind.example.json); applied after --local
//   --log <file>     write the protocol log there as JSON lines (ObserverConfig.logFile)
export async function coordinatorConfigsFromArguments(
	args: readonly string[],
): Promise<CoordinatorConfigs> {
	// 1. The flags
	let local = false;
	let configFile: string | undefined;
	let logFile: string | undefined;
	for (let index = 0; index < args.length; index++) {
		const flag = args[index];
		if (flag === "--local") {
			local = true;
			continue;
		}
		if (flag === "--config" || flag === "--log") {
			const value = args[++index];
			if (value === undefined || value.startsWith("--")) {
				throw new ConfigFileError(`${flag} needs a file`);
			}
			if (flag === "--config") {
				configFile = value;
			} else {
				logFile = value;
			}
			continue;
		}
		throw new ConfigFileError(`Unknown argument: ${flag}`);
	}

	// 2. The base, the file's values over it, then the log file
	const base = local ? LOCAL_COORDINATOR_CONFIGS : DEFAULT_COORDINATOR_CONFIGS;
	const configs =
		configFile === undefined
			? base
			: withFileValues(
					base,
					JSON.parse(await readFile(configFile, "utf8")),
					configFile,
				);
	return logFile === undefined
		? configs
		: { ...configs, observer: { ...configs.observer, logFile } };
}

// Override the base's values with a file's, refusing keys the configs do not have and values of
// another type, so a misspelled setting fails at start instead of being ignored
function withFileValues(
	base: CoordinatorConfigs,
	file: unknown,
	fileName: string,
): CoordinatorConfigs {
	if (typeof file !== "object" || file === null || Array.isArray(file)) {
		throw new ConfigFileError(`${fileName}: expected a JSON object`);
	}
	const merged: Record<string, unknown> = { ...base };
	for (const [section, values] of Object.entries(file)) {
		if (FOREIGN_SECTIONS.has(section)) {
			continue;
		}
		if (!(FILE_SECTIONS as readonly string[]).includes(section)) {
			throw new ConfigFileError(`${fileName}: unknown section "${section}"`);
		}
		if (typeof values !== "object" || values === null) {
			throw new ConfigFileError(`${fileName}: "${section}" must be an object`);
		}
		const current = base[
			section as (typeof FILE_SECTIONS)[number]
		] as unknown as Record<string, unknown>;
		for (const [key, value] of Object.entries(values)) {
			const fixed = PROTOCOL_SETTINGS[section]?.[key];
			if (fixed !== undefined && value !== fixed) {
				throw new ConfigFileError(
					`${fileName}: "${section}.${key}" is fixed by the protocol as "${fixed}"`,
				);
			}
			const expected =
				current[key] !== undefined
					? typeof current[key]
					: OPTIONAL_SETTINGS[section]?.[key];
			if (expected === undefined) {
				throw new ConfigFileError(
					`${fileName}: unknown setting "${section}.${key}"`,
				);
			}
			if (typeof value !== expected || value === null) {
				throw new ConfigFileError(
					`${fileName}: "${section}.${key}" must be a ${expected}`,
				);
			}
			const problem = VALUE_CHECKS[section]?.[key]?.(value);
			if (problem !== undefined) {
				throw new ConfigFileError(
					`${fileName}: "${section}.${key}" ${problem}`,
				);
			}
		}
		merged[section] = { ...current, ...values };
	}
	return merged as unknown as CoordinatorConfigs;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Wiring
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The swappable parts (services/); each one implements an interface in core/protocol/interfaces/internal
export interface CoordinatorServices {
	router: RequestRouter;
	matching: MatchingEngine;
	spaces: SpaceService;
}

export interface CoordinatorDependencies {
	coordinator: Did;
	gateway: AtprotoGateway;
	stores: CoordinatorStores;
	services: CoordinatorServices;
	signer: AttestationSigner;
	clock: Clock;
	onError?: (error: unknown) => void;
}

export interface RunningCoordinator {
	api: CoordinatorApi;
	billing: BillingRuntime;
	runner: TaskRunner;
	indexer: PublicIndexer;
	stop(): Promise<void>;
}

export async function startCoordinator(
	dependencies: CoordinatorDependencies,
	configs: CoordinatorConfigs = DEFAULT_COORDINATOR_CONFIGS,
): Promise<RunningCoordinator> {
	const { coordinator, gateway, stores, services, signer, clock, onError } =
		dependencies;
	const { spaces, router, matching } = services;

	// 1. The answers to calls; available before anything else, the PDS asks while spaces are set up.
	//    Records the handlers read fresh go through the indexer, which follows the firehose later
	const indexer = new PublicIndexer({
		gateway,
		publicIndex: stores.publicIndex,
		spaces,
		onError,
	});
	// The task runner starts last; until then setTimingScale answers NotReady
	let runner: TaskRunner | undefined;
	const api = new CoordinatorApiHandlers({
		coordinator,
		stores,
		gateway,
		indexer,
		timing: () => runner,
		clock,
		paymentRequired: configs.billing.paymentRequired,
	});
	const billing = new BillingRuntime(stores, configs.billing);

	// 2. The intakes, then the feeds and their spaces
	await spaces.setUpIntakes();
	await indexer.start();

	// 3. The tasks: open ones resume, then both intakes are followed.
	//    If that fails, the indexer stops too, so no firehose subscription is left open
	const tasks = new TaskRunner(
		{ stores, spaces, router, matching, signer, billing, clock, onError },
		configs.tasks,
	);
	try {
		await tasks.start();
	} catch (error) {
		await indexer.stop();
		throw error;
	}
	runner = tasks;

	return {
		api,
		billing,
		runner: tasks,
		indexer,
		stop: async () => {
			await tasks.stop();
			await indexer.stop();
		},
	};
}

// What the services act with: the coordinator's DID, its gateway and its space authority
export interface ServiceContext {
	coordinator: Did;
	gateway: AtprotoGateway;
	authority: SpaceAuthority;
}

// The services from services/: routing by coverage (S4), weighted ranking (S5), and the spaces on
// atproto Spaces (S1 to S3, S6) with the policies from policy_types/
export async function selectServices(
	context: ServiceContext,
): Promise<CoordinatorServices> {
	return {
		router: new CoverageRouting(),
		matching: new WeightedRanking(),
		spaces: new AtprotoSpaces(
			context,
			await loadSpacePolicies(context.coordinator),
		),
	};
}

// One policy per space type, with the coordinator's DID filled in for {coordinator}
async function loadSpacePolicies(
	coordinator: Did,
): Promise<AtprotoSpacePolicies> {
	const load = async (fileName: string): Promise<SpacePolicy> => {
		const text = await readFile(
			path.join(process.cwd(), POLICY_FOLDER, fileName),
			"utf8",
		);
		const { policy } = JSON.parse(
			text.replaceAll("{coordinator}", coordinator),
		);
		return policy as SpacePolicy;
	};
	return {
		task: await load("task.json"),
		requestIntake: await load("request_intake.json"),
		offerIntake: await load("offer_intake.json"),
		feed: await load("feed.json"),
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Running on the network
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Start the coordinator on the network with its secrets from the environment, and stop it cleanly
// on Ctrl+C or a stop signal
export async function main(
	configs: CoordinatorConfigs = DEFAULT_COORDINATOR_CONFIGS,
): Promise<void> {
	const coordinator = await startNetworkCoordinator(
		configs,
		readSecrets(configs.environment),
	);
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.once(signal, () => {
			coordinator.stop().then(
				() => process.exit(0),
				(error) => {
					console.error(error);
					process.exit(1);
				},
			);
		});
	}
}

export interface NetworkCoordinator {
	did: Did;
	// Port the XRPC server listens on
	port: number;
	// Stop the observer, the XRPC server and the coordinator, and close the stores
	stop(): Promise<void>;
}

export interface CoordinatorSecrets {
	accountPassword: string;
	attestationKeyHex: string;
}

// The coordinator on the network, as main() runs it; tests/e2e/ start it on an in-process PDS
export async function startNetworkCoordinator(
	configs: CoordinatorConfigs,
	{ accountPassword, attestationKeyHex }: CoordinatorSecrets,
): Promise<NetworkCoordinator> {
	const { identity, runtime, data } = configs;

	// 1. The coordinator's session at the Hivemind PDS
	const agent = await logInCoordinator(identity, accountPassword);
	// did:web:<webDomain> in production, a did:plc on a local PDS
	const coordinator = agent.assertDid;

	// 2. The attestation key, and the DID document that must publish it with the coordinator
	// service: without them agents cannot verify assignments, and PDSes deny every write to the
	// managed spaces (their checkAccess call has nowhere to go)
	const signer = await P256AttestationSigner.fromPrivateKeyHex(
		attestationKeyHex,
		attestationKeyId(coordinator, identity),
	);
	// DID documents are cached (an hour, then refreshed in the background): the PDS's checkAccess
	// calls are signed as the coordinator, and each verification resolves its key; without a cache
	// that is a request to the PLC directory per call. A failed verification refreshes the key
	const didResolver = identityResolverFor(identity.plcUrl, new MemoryCache());
	const published = await didResolver.did.resolve(coordinator, true);
	const problems = identityProblems(published, identity, signer.publicDidKey());
	if (problems.length > 0) {
		throw new UnpublishedIdentityError(coordinator, problems);
	}

	// 3. Storage and network access. Pushed space changes reach the XRPC server, which therefore
	//    listens before the coordinator follows any space; its API is attached once it runs
	const stores = openSqliteStores(data, coordinator);
	const notifications = new SpaceNotificationReceiver();
	const syncFor = (revisionStore?: RevisionStore): SpaceSync | undefined =>
		runtime.followSpaces === "push"
			? new SpaceSync({
					endpoint: runtime.spaceNotifyUrl ?? identity.serviceUrl,
					notifications,
					...(revisionStore === undefined ? {} : { revisionStore }),
					resyncIntervalMs: runtime.spaceResyncIntervalMs,
					onError: (error) => console.error(error),
				})
			: undefined;
	const sync = syncFor(stores.revisions);
	const gateway = new PdsGateway({
		agent,
		didResolver,
		firehoseService: firehosesOf(runtime),
		revisionStore: stores.revisions,
		...(sync === undefined ? {} : { sync }),
		pollIntervalMs: runtime.spacePollIntervalMs,
		onError: (error) => console.error(error),
	});
	const authority = new PdsSpaceAuthority(agent);
	let server: RunningXrpcServer;
	try {
		server = await startXrpcServer({
			coordinator,
			serviceFragment: identity.serviceFragment,
			resolveSigningKey: (did, forceRefresh) =>
				didResolver.did.resolveAtprotoKey(did, forceRefresh),
			clock: systemClock,
			port: runtime.xrpcPort,
			spaceNotifications: notifications,
		});
	} catch (error) {
		sync?.stop();
		stores.close();
		throw error;
	}

	// 4. The services and the coordinator; a coordinator that cannot start stops the server
	const services = await selectServices({ coordinator, gateway, authority });
	let running: RunningCoordinator;
	try {
		running = await startCoordinator(
			{ coordinator, gateway, stores, services, signer, clock: systemClock },
			configs,
		);
	} catch (error) {
		sync?.stop();
		await server.close();
		stores.close();
		throw error;
	}
	server.attach(running.api);
	console.log(
		`Coordinator ${coordinator} listening on port ${server.port}; spaces followed by ${runtime.followSpaces}`,
	);

	// 5. The protocol log, if configured: the observer gets a gateway (and with push, a sync)
	//    without a revision store, so it reads every space from the start, and the feeds the index
	//    knows already
	const { logFile } = configs.observer;
	let observer: ProtocolObserver | undefined;
	let observerSync: SpaceSync | undefined;
	let protocolLog: ReturnType<typeof openProtocolLogFile> | undefined;
	if (logFile !== undefined) {
		protocolLog = openProtocolLogFile(logFile);
		observerSync = syncFor();
		observer = new ProtocolObserver(
			{
				gateway: new PdsGateway({
					agent,
					didResolver,
					firehoseService: firehosesOf(runtime),
					...(observerSync === undefined ? {} : { sync: observerSync }),
					pollIntervalMs: runtime.spacePollIntervalMs,
					onError: (error) => console.error(error),
				}),
				coordinator,
				clock: systemClock,
				onEntry: protocolLog.write,
				feeds: (await stores.publicIndex.listFeeds()).map(({ uri }) => uri),
			},
			configs.observer,
		);
		await observer.start();
		console.log(`Protocol log: ${logFile}`);
	}

	return {
		did: coordinator,
		port: server.port,
		// Every part is stopped even if one fails; the failures are reported together afterwards
		stop: async () => {
			observer?.stop();
			observerSync?.stop();
			sync?.stop();
			const failures: unknown[] = [];
			for (const stopPart of [
				async () => protocolLog?.close(),
				() => server.close(),
				() => running.stop(),
				async () => stores.close(),
			]) {
				try {
					await stopPart();
				} catch (error) {
					failures.push(error);
				}
			}
			if (failures.length > 0) {
				throw new AggregateError(
					failures,
					"The coordinator did not stop cleanly",
				);
			}
		},
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Running on the in-memory network
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface InMemoryCoordinator {
	did: Did;
	// did:key of its attestation key (#hivemind_attestation). The in-memory network resolves no
	// DID documents, so an agent's AttestationVerifier is given this key directly
	attestationDidKey: string;
	// The coordinator's gateway; as the space authority it may read every one of its spaces
	gateway: AtprotoGateway;
	running: RunningCoordinator;
	// The protocol observer, when onProtocolLog was given
	observer?: ProtocolObserver;
	// Stop the protocol observer, if one runs, and the coordinator
	stop(): Promise<void>;
}

export interface InMemoryCoordinatorOptions {
	// Time for deadlines; defaults to the system clock
	clock?: Clock;
	// Failures in background work; defaults to console.error
	onError?: (error: unknown) => void;
	// Receive the protocol log: a ProtocolObserver starts with the coordinator, before anything
	// else is written, with configs.observer
	onProtocolLog?: (entry: ProtocolLogEntry) => void;
}

// Start a coordinator on the in-memory network with the services main() uses, memory stores and a
// fresh attestation key, and answer its calls (register, checkAccess) on that network.
// For the demo and tests: nothing is kept, and the key is published nowhere, since the in-memory
// network resolves no DID documents. All participants must use the same network object.
export async function startInMemoryCoordinator(
	network: AtProtocolNetwork,
	coordinator: Did,
	options: InMemoryCoordinatorOptions = {},
	configs: CoordinatorConfigs = DEFAULT_COORDINATOR_CONFIGS,
): Promise<InMemoryCoordinator> {
	const gateway = new LocalSimGateway(network, coordinator);
	const authority = new LocalSimSpaceAuthority(network, coordinator);
	const clock = options.clock ?? systemClock;
	const keypair = await P256Keypair.create({ exportable: true });
	const signer = await P256AttestationSigner.fromPrivateKeyHex(
		Buffer.from(await keypair.export()).toString("hex"),
		attestationKeyId(coordinator, configs.identity),
	);
	const running = await startCoordinator(
		{
			coordinator,
			gateway,
			stores: createMemoryStores(coordinator),
			services: await selectServices({ coordinator, gateway, authority }),
			signer,
			clock,
			onError: options.onError,
		},
		configs,
	);
	network.registerService(
		coordinatorServiceId(coordinator),
		toLocalSimService(running.api),
	);

	// The observer reads with a gateway of its own, so its watches stay apart from the coordinator's
	let observer: ProtocolObserver | undefined;
	if (options.onProtocolLog !== undefined) {
		observer = new ProtocolObserver(
			{
				gateway: new LocalSimGateway(network, coordinator),
				coordinator,
				clock,
				onEntry: options.onProtocolLog,
				onError: options.onError,
			},
			configs.observer,
		);
		await observer.start();
	}
	return {
		did: coordinator,
		attestationDidKey: signer.publicDidKey(),
		gateway,
		running,
		...(observer === undefined ? {} : { observer }),
		stop: async () => {
			observer?.stop();
			await running.stop();
		},
	};
}

// Every firehose the public-record index follows: the relay's (or the PDS's), and those of further
// PDSes no relay gathers (RuntimeConfig.moreFirehoseUrls)
export function firehosesOf(runtime: RuntimeConfig): string[] {
	return [runtime.firehoseUrl, ...(runtime.moreFirehoseUrls ?? [])];
}

// Runs when started directly: node dist/core/coordinator/main.js
if (
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	if (installNativeCrypto()) {
		console.log(NATIVE_CRYPTO_NOTE);
	}
	coordinatorConfigsFromArguments(process.argv.slice(2))
		.then(main)
		.catch((error) => {
			console.error(error);
			process.exit(1);
		});
}
