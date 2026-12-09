import { mkdirSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cidForCbor } from "@atproto/common";
import * as plc from "@did-plc/lib";
import { PlcServer } from "@did-plc/server";

// A PLC directory of the deployment's own (ADR-025): the registry that stores the signed
// operation log of every did:plc and answers with its DID document. The public one at
// plc.directory limits how many identities one server may register; a stress test needs
// thousands of synthetic accounts, created quickly. This one runs beside the PDS, takes any
// number, and keeps them in one SQLite file.
//
// It lays over the public directory instead of replacing it: an identity registered here is
// served from here, and a request about one that is not (an account made before the switch, the
// coordinator's own) is passed on to the upstream directory, reads and updates alike. So the
// accounts that exist stay valid, and only new identities are private to this deployment: no one
// outside can resolve them.
//
// The server is @did-plc/server, the one plc.directory runs and the local test network starts in
// memory (@atproto/dev-env); the store below takes the place of its Postgres one, with the same
// rules (@did-plc/lib checks every operation).
// Started by deploy/plc_server.mjs. Written with erasable types only: the deployment loads this
// file as TypeScript.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const DID_PLC_PREFIX = "did:plc:";
// The largest operation taken, as @did-plc/server's own limit for a request body
const MAX_BODY_BYTES = 100_000;
// How long the upstream directory has to answer a request passed on to it
const UPSTREAM_TIMEOUT_MS = 10_000;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Types
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export interface PlcDirectoryOptions {
	// Port to listen on; any free one when left out, as the tests do
	port?: number;
	// The SQLite file with the operations; ":memory:" keeps none
	databasePath: string;
	// The directory that knows the identities this one does not (https://plc.directory); none:
	// this directory stands alone
	upstreamUrl?: string;
}

export interface PlcDirectory {
	url: string;
	// Identities registered here
	count(): number;
	close(): Promise<void>;
}

interface OperationRow {
	did: string;
	operation: string;
	cid: string;
	nullified: number;
	createdAt: string;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Store
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The operations in SQLite, one row each in the order they came; what @did-plc/server asks of
// its database (PlcDatabase). A written operation is on disk before it is confirmed (WAL,
// synchronous FULL, as the coordinator's stores, ADR-022)
export class SqlitePlcStore {
	private readonly database: DatabaseSync;
	// One operation is checked and written at a time, so two for the same identity cannot both
	// follow the same last one
	private turn: Promise<unknown> = Promise.resolve();

	constructor(databasePath: string) {
		if (databasePath !== ":memory:") {
			mkdirSync(path.dirname(databasePath), { recursive: true });
		}
		this.database = new DatabaseSync(databasePath);
		this.database.exec(
			`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
			 CREATE TABLE IF NOT EXISTS operations (
				position INTEGER PRIMARY KEY AUTOINCREMENT,
				did TEXT NOT NULL,
				operation TEXT NOT NULL,
				cid TEXT NOT NULL,
				nullified INTEGER NOT NULL DEFAULT 0,
				createdAt TEXT NOT NULL
			 );
			 CREATE INDEX IF NOT EXISTS operations_by_did ON operations (did, position);`,
		);
	}

	async close(): Promise<void> {
		await this.turn.catch(() => {});
		this.database.close();
	}

	async healthCheck(): Promise<void> {
		this.database.prepare("SELECT 1").get();
	}

	// Identities with at least one operation
	count(): number {
		const row = this.database
			.prepare("SELECT COUNT(DISTINCT did) AS dids FROM operations")
			.get() as { dids: number };
		return row.dids;
	}

	// Check the operation against the identity's log (@did-plc/lib: signature, keys, order) and
	// add it; rejects if it is not a valid next one
	validateAndAddOp(did: string, proposed: plc.OpOrTombstone): Promise<void> {
		const added = this.turn.then(async () => {
			const before = await this.indexedOpsForDid(did);
			const { nullified } = await plc.assureValidNextOp(did, before, proposed);
			const cid = await cidForCbor(proposed);
			this.database.exec("BEGIN");
			try {
				this.database
					.prepare(
						"INSERT INTO operations (did, operation, cid, createdAt) VALUES (?, ?, ?, ?)",
					)
					.run(
						did,
						JSON.stringify(proposed),
						cid.toString(),
						new Date().toISOString(),
					);
				// An operation signed with a higher key within the recovery window undoes later ones
				for (const undone of nullified) {
					this.database
						.prepare(
							"UPDATE operations SET nullified = 1 WHERE did = ? AND cid = ?",
						)
						.run(did, undone.toString());
				}
				this.database.exec("COMMIT");
			} catch (error) {
				this.database.exec("ROLLBACK");
				throw error;
			}
		});
		// The next one's turn comes whether this one was valid or not
		this.turn = added.catch(() => {});
		return added;
	}

	async opsForDid(did: string): Promise<plc.CompatibleOpOrTombstone[]> {
		return (await this.indexedOpsForDid(did)).map(({ operation }) => operation);
	}

	async indexedOpsForDid(
		did: string,
		includeNullified = false,
	): Promise<plc.IndexedOperation[]> {
		const rows = this.database
			.prepare(
				`SELECT did, operation, cid, nullified, createdAt FROM operations
				 WHERE did = ? ${includeNullified ? "" : "AND nullified = 0"} ORDER BY position`,
			)
			.all(did) as unknown as OperationRow[];
		return Promise.all(
			rows.map(async (row) => {
				const operation = JSON.parse(
					row.operation,
				) as plc.CompatibleOpOrTombstone;
				return {
					did: row.did,
					operation,
					// The same content address as when it was written, as an object again
					cid: await cidForCbor(operation),
					nullified: row.nullified === 1,
					createdAt: new Date(row.createdAt),
				};
			}),
		);
	}

	async lastOpForDid(did: string): Promise<plc.CompatibleOpOrTombstone | null> {
		const row = this.database
			.prepare(
				"SELECT operation FROM operations WHERE did = ? AND nullified = 0 ORDER BY position DESC LIMIT 1",
			)
			.get(did) as { operation: string } | undefined;
		return row === undefined
			? null
			: (JSON.parse(row.operation) as plc.CompatibleOpOrTombstone);
	}

	// Whether the identity is registered here
	has(did: string): boolean {
		return (
			this.database
				.prepare("SELECT 1 FROM operations WHERE did = ? LIMIT 1")
				.get(did) !== undefined
		);
	}

	// The operations in the order they came, for a copy of the directory
	async exportOps(count: number, after?: Date): Promise<plc.ExportedOp[]> {
		const rows = this.database
			.prepare(
				`SELECT did, operation, cid, nullified, createdAt FROM operations
				 WHERE createdAt > ? ORDER BY position LIMIT ?`,
			)
			.all(after?.toISOString() ?? "", count) as unknown as OperationRow[];
		return rows.map((row) => ({
			did: row.did,
			operation: JSON.parse(row.operation) as plc.CompatibleOpOrTombstone,
			cid: row.cid,
			nullified: row.nullified === 1,
			createdAt: row.createdAt,
		}));
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Directory
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Start the directory. A request about an identity registered here, and every new identity
// (an operation without a previous one), is answered here; one about an identity registered
// only upstream is passed on
export async function startPlcDirectory(
	options: PlcDirectoryOptions,
): Promise<PlcDirectory> {
	const store = new SqlitePlcStore(options.databasePath);
	const { app } = PlcServer.create({ db: store });
	const upstream = options.upstreamUrl?.replace(/\/+$/, "");

	const handle = async (
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> => {
		const did = didOf(request.url ?? "/");
		if (upstream === undefined || did === undefined || store.has(did)) {
			app(request, response);
			return;
		}
		if (request.method === "POST") {
			// A first operation makes a new identity, here; a later one belongs to an identity
			// the upstream directory holds. The body is read once and handed on either way
			const body = await bodyOf(request);
			if (isFirstOperation(body)) {
				// express.json leaves a body alone that is marked as read
				Object.assign(request, { body: JSON.parse(body), _body: true });
				app(request, response);
				return;
			}
			await passOn(upstream, request, response, body);
			return;
		}
		await passOn(upstream, request, response);
	};
	const server: Server = createServer((request, response) => {
		handle(request, response).catch((error) => {
			if (!response.headersSent) {
				response.writeHead(error instanceof BodyTooLarge ? 413 : 502, {
					"content-type": "application/json",
				});
			}
			response.end(
				JSON.stringify({
					message: error instanceof Error ? error.message : String(error),
				}),
			);
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 0, resolve);
	});
	const address = server.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;
	// Closing twice closes once
	let closed: Promise<void> | undefined;
	return {
		url: `http://localhost:${port}`,
		count: () => store.count(),
		close: () => {
			closed ??= (async () => {
				await new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				});
				await store.close();
			})();
			return closed;
		},
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

class BodyTooLarge extends Error {}

// The identity a request is about: the first part of its path, if that is a did:plc
function didOf(url: string): string | undefined {
	const first = url.split("?")[0]?.split("/")[1] ?? "";
	let did: string;
	try {
		did = decodeURIComponent(first);
	} catch {
		return undefined;
	}
	return did.startsWith(DID_PLC_PREFIX) ? did : undefined;
}

// A request's whole body as text
async function bodyOf(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of request) {
		bytes += (chunk as Buffer).length;
		if (bytes > MAX_BODY_BYTES) {
			throw new BodyTooLarge("The operation is too large");
		}
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

// Whether a posted body is an operation that starts an identity: it names no previous one. A
// body that is no JSON object is left to the server here, which refuses it
function isFirstOperation(body: string): boolean {
	try {
		const operation = JSON.parse(body) as { prev?: unknown } | null;
		return (
			typeof operation !== "object" ||
			operation === null ||
			operation.prev === null ||
			operation.prev === undefined
		);
	} catch {
		return true;
	}
}

// Ask the upstream directory and give its answer back as it came
async function passOn(
	upstream: string,
	request: IncomingMessage,
	response: ServerResponse,
	body?: string,
): Promise<void> {
	const answer = await fetch(`${upstream}${request.url ?? "/"}`, {
		method: request.method ?? "GET",
		headers: {
			accept: request.headers.accept ?? "application/json",
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		...(body === undefined ? {} : { body }),
		signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
	});
	response.writeHead(answer.status, {
		"content-type": answer.headers.get("content-type") ?? "application/json",
	});
	response.end(Buffer.from(await answer.arrayBuffer()));
}
