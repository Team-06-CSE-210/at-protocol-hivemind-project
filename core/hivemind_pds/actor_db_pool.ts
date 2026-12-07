import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";

// Keeps account databases open in the PDS between requests. @atproto/pds 0.6.4 opens an account's
// SQLite database for every request and closes it again (ActorStore.read, transact,
// writeNoTransaction): a fresh connection reads the database's schema before its first statement,
// and closing writes the log back into the database. In the load test that was 27% of the PDS's
// CPU, against 13% for the queries themselves (docs/Load_Test.md).
//
// installActorDbPool replaces those methods of the PDS's actor store with versions that hand the
// same connection to the next request instead of closing it. Each request still has a connection
// to itself while it runs; an account keeps at most MAX_IDLE_PER_ACCOUNT idle ones, all accounts
// together MAX_IDLE (the least recently used closes first), and one idle for IDLE_MS closes. After
// a database error (SQLITE_…) the connection is closed, as before, since it might still be in a
// transaction; after any other error the request's transaction was rolled back, so it goes back. Deleting an account (destroy) closes its idle connections first, and those
// still in use close when their request ends. Databases opened outside these three methods (the
// repo exports) are opened and closed as before.
//
// It also keeps each connection's statements prepared (better-sqlite3's Database.prepare, in this
// process): Kysely prepares every query again, even on a connection that ran it a moment ago. A
// statement still iterating a result is not handed out again; only Kysely prepares statements in
// the PDS, and it never binds one or changes its mode. With both, the PDS's SQLite share fell from
// 46% to under 25% of its CPU (docs/Load_Test.md).
//
// Off with HIVEMIND_DB_POOL=0, or when the PDS checkpoints its logs itself
// (disableWalAutoCheckpoint): a connection that stays open would keep its log growing.
// The local PDS (start_local.ts) and the deployed one (deploy/pds_server.mjs) install it.
// Written with erasable types only: the deployed PDS loads this file as TypeScript.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export const DB_POOL_VARIABLE = "HIVEMIND_DB_POOL";

// Idle connections kept: in all (about three open files each) and per account
const MAX_IDLE = 256;
const MAX_IDLE_PER_ACCOUNT = 4;
// An idle connection closes after this long unused; looked at this often
const IDLE_MS = 60_000;
const SWEEP_MS = 15_000;
// Prepared statements kept per connection; an account database's queries are a few dozen
const MAX_STATEMENTS = 200;

// What an entry point logs once installed
export const DB_POOL_NOTE = `Account databases kept open between requests (${DB_POOL_VARIABLE}=0 turns it off)`;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Types
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// What the pool uses of an account database (Database of @atproto/pds)
type Db = {
	readonly destroyed: boolean;
	close(): Promise<void>;
	[Symbol.asyncDispose](): Promise<void>;
};

type Use = (
	did: string,
	fn: (store: never) => Promise<unknown>,
) => Promise<unknown>;

// What the pool replaces and uses of the PDS's actor store (ActorStore of @atproto/pds 0.6.4)
export type PoolableActorStore = {
	cfg: { disableWalAutoCheckpoint?: boolean };
	getLocation(did: string): Promise<{ dbLocation: string }>;
	openDb(did: string): Promise<Db>;
	read: Use;
	transact: Use;
	writeNoTransaction: Use;
	destroy(did: string): Promise<void>;
};

export interface ActorDbPoolStats {
	// Connections opened, handed out again from the pool, and closed by it
	opened: number;
	reused: number;
	closed: number;
	// Idle now
	idle: number;
	// Statements prepared, and handed out again prepared (all connections of this process)
	statementsPrepared: number;
	statementsReused: number;
}

export interface ActorDbPool {
	stats(): ActorDbPoolStats;
	// Close every idle connection and keep none from now on (when the PDS stops)
	closeAll(): Promise<void>;
}

// One request's use of a database: the connection it was given, and where it belongs
type Lease = {
	db?: Db;
	location?: string;
	generation?: number;
};

type Idle = { db: Db; since: number };

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Installing
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const installed = new WeakSet<object>();

// Replace the store's methods named at the top; undefined if turned off, already installed, or the
// PDS checkpoints its logs itself
export function installActorDbPool(
	actorStore: object,
	environment: Readonly<Record<string, string | undefined>> = process.env,
): ActorDbPool | undefined {
	const store = actorStore as PoolableActorStore;
	if (
		environment[DB_POOL_VARIABLE] === "0" ||
		store.cfg.disableWalAutoCheckpoint === true ||
		installed.has(store)
	) {
		return undefined;
	}
	installed.add(store);
	const pool = new Pool();
	keepStatementsPrepared();

	// 1. Opening: an idle connection of the account if there is one, else a new one as before.
	//    Only the first database a request of read, transact or writeNoTransaction opens is its
	//    lease; the request, not the database, decides where it goes afterwards
	const { openDb } = store;
	const leases = new AsyncLocalStorage<Lease>();
	store.openDb = async (did) => {
		const lease = leases.getStore();
		if (lease === undefined || lease.db !== undefined) {
			return openDb.call(store, did);
		}
		const { dbLocation } = await store.getLocation(did);
		const db =
			pool.take(dbLocation) ?? (await pool.open(() => openDb.call(store, did)));
		lease.db = db;
		lease.location = dbLocation;
		lease.generation = pool.generationOf(dbLocation);
		// Not closed when the request's store is disposed: the request hands it back
		Object.defineProperty(db, Symbol.asyncDispose, {
			configurable: true,
			value: async () => {},
		});
		return db;
	};

	// 2. The three ways a request uses a database: afterwards its connection goes back, or is
	//    closed after an error
	for (const name of ["read", "transact", "writeNoTransaction"] as const) {
		const use = store[name];
		store[name] = async (did, fn) => {
			const lease: Lease = {};
			let ok = true;
			try {
				return await leases.run(lease, () => use.call(store, did, fn));
			} catch (error) {
				ok = !isDatabaseError(error);
				throw error;
			} finally {
				const { db, location, generation } = lease;
				if (db !== undefined && location !== undefined) {
					delete (db as Partial<Db>)[Symbol.asyncDispose];
					await pool.giveBack(
						db,
						location,
						ok && generation === pool.generationOf(location),
					);
				}
			}
		};
	}

	// 3. Deleting an account: its idle connections close first, and those in use when they end
	const { destroy } = store;
	store.destroy = async (did) => {
		const { dbLocation } = await store.getLocation(did);
		await pool.drop(dbLocation);
		return destroy.call(store, did);
	};

	return pool;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Pool
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

class Pool implements ActorDbPool {
	// Idle connections by database file, least recently given back first
	private readonly idle = new Map<string, Idle[]>();
	// Bumped when an account is deleted, so its connections in use are not kept
	private readonly generations = new Map<string, number>();
	private idleCount = 0;
	private counts = { opened: 0, reused: 0, closed: 0 };
	private closedForGood = false;
	private readonly sweeper: ReturnType<typeof setInterval>;

	constructor() {
		this.sweeper = setInterval(() => this.sweep(), SWEEP_MS);
		this.sweeper.unref?.();
	}

	stats(): ActorDbPoolStats {
		return { ...this.counts, idle: this.idleCount, ...statementCounts };
	}

	generationOf(location: string): number {
		return this.generations.get(location) ?? 0;
	}

	async open(open: () => Promise<Db>): Promise<Db> {
		const db = await open();
		this.counts.opened++;
		return db;
	}

	// The most recently given back idle connection of this database, if any
	take(location: string): Db | undefined {
		const list = this.idle.get(location);
		const entry = list?.pop();
		if (entry === undefined) {
			return undefined;
		}
		this.idleCount--;
		if (list?.length === 0) {
			this.idle.delete(location);
		}
		this.counts.reused++;
		return entry.db;
	}

	// Keep a connection for the next request, or close it
	async giveBack(db: Db, location: string, keep: boolean): Promise<void> {
		const list = this.idle.get(location) ?? [];
		if (
			!keep ||
			db.destroyed ||
			this.closedForGood ||
			list.length >= MAX_IDLE_PER_ACCOUNT
		) {
			await this.close(db);
			return;
		}
		// Most recently used last, in the map as in the list
		this.idle.delete(location);
		list.push({ db, since: Date.now() });
		this.idle.set(location, list);
		this.idleCount++;
		while (this.idleCount > MAX_IDLE) {
			this.closeOldest();
		}
	}

	// An account deleted: close its idle connections, and keep none of those in use
	async drop(location: string): Promise<void> {
		this.generations.set(location, this.generationOf(location) + 1);
		const list = this.idle.get(location) ?? [];
		this.idle.delete(location);
		this.idleCount -= list.length;
		await Promise.all(list.map(({ db }) => this.close(db)));
	}

	async closeAll(): Promise<void> {
		this.closedForGood = true;
		clearInterval(this.sweeper);
		const all = [...this.idle.values()].flat();
		this.idle.clear();
		this.idleCount = 0;
		await Promise.all(all.map(({ db }) => this.close(db)));
	}

	// Close what has been idle for IDLE_MS
	private sweep(): void {
		const before = Date.now() - IDLE_MS;
		for (const [location, list] of this.idle) {
			const stale = list.filter(({ since }) => since < before);
			if (stale.length === 0) {
				continue;
			}
			const fresh = list.filter(({ since }) => since >= before);
			if (fresh.length === 0) {
				this.idle.delete(location);
			} else {
				this.idle.set(location, fresh);
			}
			this.idleCount -= stale.length;
			for (const { db } of stale) {
				void this.close(db);
			}
		}
	}

	// The least recently used database's oldest idle connection, closed while the request that
	// gave one back goes on
	private closeOldest(): void {
		const first = this.idle.entries().next();
		if (first.done === true) {
			this.idleCount = 0;
			return;
		}
		const [location, list] = first.value;
		const oldest = list.shift();
		if (list.length === 0) {
			this.idle.delete(location);
		}
		if (oldest !== undefined) {
			this.idleCount--;
			void this.close(oldest.db);
		}
	}

	// @atproto/pds logs a failed close and goes on; so does the pool
	private async close(db: Db): Promise<void> {
		this.counts.closed++;
		await db.close();
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Prepared statements
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// What is used of a better-sqlite3 statement
type Statement = { readonly busy: boolean };
type Prepare = (this: object, sql: string) => Statement;

const statementCounts = { statementsPrepared: 0, statementsReused: 0 };
let statementsKept = false;

// Replace better-sqlite3's Database.prepare, the copy @atproto/pds loads, with one that keeps each
// connection's statements by their SQL (the least recently prepared dropped first)
function keepStatementsPrepared(): void {
	if (statementsKept) {
		return;
	}
	statementsKept = true;
	const fromHere = createRequire(import.meta.url);
	const fromPds = createRequire(fromHere.resolve("@atproto/pds"));
	const database = fromPds("better-sqlite3") as {
		prototype: { prepare: Prepare };
	};
	const { prepare } = database.prototype;
	const kept = new WeakMap<object, Map<string, Statement>>();
	database.prototype.prepare = function (this: object, sql: string) {
		let statements = kept.get(this);
		if (statements === undefined) {
			statements = new Map();
			kept.set(this, statements);
		}
		const known = statements.get(sql);
		if (known !== undefined && !known.busy) {
			statementCounts.statementsReused++;
			return known;
		}
		const statement = prepare.call(this, sql);
		statementCounts.statementsPrepared++;
		// One busy iterating keeps its place; the new one serves this call only
		if (known === undefined) {
			if (statements.size >= MAX_STATEMENTS) {
				const oldest = statements.keys().next();
				if (oldest.done !== true) {
					statements.delete(oldest.value);
				}
			}
			statements.set(sql, statement);
		}
		return statement;
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Whether an error, or one it was caused by, came from SQLite (better-sqlite3's SqliteError)
function isDatabaseError(error: unknown): boolean {
	for (
		let cause = error, depth = 0;
		cause !== undefined && depth < 5;
		depth++
	) {
		if (typeof cause !== "object" || cause === null) {
			return false;
		}
		const { code, name } = cause as { code?: unknown; name?: unknown };
		if (
			name === "SqliteError" ||
			(typeof code === "string" && code.startsWith("SQLITE_"))
		) {
			return true;
		}
		cause = (cause as { cause?: unknown }).cause;
	}
	return false;
}
