import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { P256Keypair } from "@atproto/crypto";
import { IdResolver } from "@atproto/identity";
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
	PdsGateway,
	PdsSpaceAuthority,
} from "../protocol/communication/network/at_gateway_pds.js";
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
import type { CoordinatorStores } from "../protocol/interfaces/internal/stores.js";
import type { Did } from "../protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../protocol/protocol_config/coordinator_service.js";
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
import { type DataConfig, DEFAULT_DATA_CONFIG } from "./config/data_config.js";
import {
	DEFAULT_ENVIRONMENT_CONFIG,
	type EnvironmentConfig,
} from "./config/environment_config.js";
import {
	DEFAULT_IDENTITY_CONFIG,
	type IdentityConfig,
} from "./config/identity_config.js";
import {
	DEFAULT_OBSERVER_CONFIG,
	type ObserverConfig,
} from "./config/observer_config.js";
import {
	DEFAULT_RUNTIME_CONFIG,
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
	const api = new CoordinatorApiHandlers({
		coordinator,
		stores,
		gateway,
		indexer,
		clock,
	});
	const billing = new BillingRuntime(stores, configs.billing);

	// 2. The intakes, then the feeds and their spaces
	await spaces.setUpIntakes();
	await indexer.start();

	// 3. The tasks: open ones resume, then both intakes are followed.
	//    If that fails, the indexer stops too, so no firehose subscription is left open
	const runner = new TaskRunner(
		{ stores, spaces, router, matching, signer, billing, clock, onError },
		configs.tasks,
	);
	try {
		await runner.start();
	} catch (error) {
		await indexer.stop();
		throw error;
	}

	return {
		api,
		billing,
		runner,
		indexer,
		stop: async () => {
			await runner.stop();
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

export async function main(
	configs: CoordinatorConfigs = DEFAULT_COORDINATOR_CONFIGS,
): Promise<void> {
	const { identity, runtime, data, environment } = configs;

	// 1. Secrets and the coordinator's session at the Hivemind PDS
	const { accountPassword, attestationKeyHex } = readSecrets(environment);
	const agent = await logInCoordinator(identity, accountPassword);
	// did:web:<webDomain> in production, a did:plc on a local PDS
	const coordinator = agent.assertDid;

	// 2. The attestation key, and the DID document that must publish it with the coordinator
	// service: without them agents cannot verify assignments, and PDSes deny every write to the
	// managed spaces (their checkUserAccess call has nowhere to go)
	const signer = await P256AttestationSigner.fromPrivateKeyHex(
		attestationKeyHex,
		attestationKeyId(coordinator, identity),
	);
	const didResolver = new IdResolver({ plcUrl: identity.plcUrl });
	const published = await didResolver.did.resolve(coordinator, true);
	const problems = identityProblems(published, identity, signer.publicDidKey());
	if (problems.length > 0) {
		throw new UnpublishedIdentityError(coordinator, problems);
	}

	// 3. Storage and network access
	const stores = openSqliteStores(data, coordinator);
	const gateway = new PdsGateway({
		agent,
		didResolver,
		firehoseService: runtime.firehoseUrl,
		revisionStore: stores.revisions,
		pollIntervalMs: runtime.spacePollIntervalMs,
		onError: (error) => console.error(error),
	});
	const authority = new PdsSpaceAuthority(agent);

	// 4. The services, the coordinator and its XRPC server
	const services = await selectServices({ coordinator, gateway, authority });
	const running = await startCoordinator(
		{ coordinator, gateway, stores, services, signer, clock: systemClock },
		configs,
	);
	// A server that cannot listen (port in use) stops what already runs
	let server: RunningXrpcServer;
	try {
		server = await startXrpcServer({
			api: running.api,
			coordinator,
			serviceFragment: identity.serviceFragment,
			resolveSigningKey: (did, forceRefresh) =>
				didResolver.did.resolveAtprotoKey(did, forceRefresh),
			clock: systemClock,
			port: runtime.xrpcPort,
		});
	} catch (error) {
		await running.stop();
		stores.close();
		throw error;
	}
	console.log(`Coordinator ${coordinator} listening on port ${server.port}`);

	// 5. The protocol log, if configured: the observer gets a gateway without a revision store,
	//    so it reads every space from the start, and the feeds the index knows already
	const { logFile } = configs.observer;
	let observer: ProtocolObserver | undefined;
	let protocolLog: ReturnType<typeof openProtocolLogFile> | undefined;
	if (logFile !== undefined) {
		protocolLog = openProtocolLogFile(logFile);
		observer = new ProtocolObserver(
			{
				gateway: new PdsGateway({
					agent,
					didResolver,
					firehoseService: runtime.firehoseUrl,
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

	// 6. Stop cleanly on Ctrl+C or a stop signal
	const shutDown = async () => {
		observer?.stop();
		await protocolLog?.close();
		await server.close();
		await running.stop();
		stores.close();
	};
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.once(signal, () => {
			shutDown().then(
				() => process.exit(0),
				(error) => {
					console.error(error);
					process.exit(1);
				},
			);
		});
	}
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
// fresh attestation key, and answer its calls (register, checkUserAccess) on that network.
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

// Runs when started directly: node dist/core/coordinator/main.js
if (
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main().catch((error) => {
		console.error(error);
		process.exit(1);
	});
}
