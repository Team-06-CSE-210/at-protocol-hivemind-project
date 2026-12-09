import assert from "node:assert/strict";
import { test } from "node:test";
import {
	NotificationRefused,
	type NotifyTarget,
	SpaceNotificationReceiver,
	type SpaceReader,
	SpaceSync,
	type SpaceUpdate,
	type SpaceWriter,
	type SyncAuthorization,
	type WriterSync,
} from "../../core/protocol/communication/network/space_sync.js";
import {
	type RecordChange,
	SpaceAccessDeniedError,
	WriterGoneError,
} from "../../core/protocol/interfaces/internal/atproto_gateway.js";
import type {
	Did,
	SpaceRef,
	TypedObject,
} from "../../core/protocol/interfaces/internal/types.js";

// SpaceSync against a space host stand-in: which account carries the registration, how often a
// space is read, and how lost or reordered notifications are caught up (ADR-016). The real space
// host is in pds_gateway.test.ts (the gateway contract, with push).

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Test world
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const SPACE =
	"at:space/did:plc:coordinator/com.hivemind-network.space.task/t1" as SpaceRef;
const WRITER = "did:plc:writer" as Did;
const COLLECTION = "com.hivemind-network.agent.progress";
const ENDPOINT = "https://runner.example.org";
const HOUR_MS = 3_600_000;

// One space on a stand-in space host: one writer whose records are kept as its log of revisions
class StandInHost {
	readonly members = new Set<Did>();
	// Every authorizeSync call: who asked, and whether it carried the target
	readonly authorizations: Array<{ account: Did; target?: NotifyTarget }> = [];
	// Every read: writer list or repo/ops
	readonly reads: string[] = [];
	registered?: NotifyTarget;
	// The writer's account was deleted: the host still lists it, but its repo is gone
	gone = false;
	private revision = 0;
	private spaceRevision = 0;
	private readonly log: Array<{ rev: string; change: RecordChange }> = [];

	constructor(private readonly receiver: SpaceNotificationReceiver) {}

	reader(account: Did): SpaceReader {
		return {
			did: account,
			authorizeSync: async (space, target) => {
				this.authorizations.push({
					account,
					...(target === undefined ? {} : { target }),
				});
				if (!this.members.has(account)) {
					// A refused request withdraws the registration it carries
					if (target !== undefined && this.registered?.token === target.token) {
						this.registered = undefined;
					}
					throw new SpaceAccessDeniedError(`${account} may not read ${space}`);
				}
				if (target !== undefined) {
					this.receiver.confirmRegistration({
						space,
						token: target.token,
						challenge: "c",
					});
					this.registered = target;
				}
				return {
					expiresAtMs: Date.now() + HOUR_MS,
					spaceRev: this.spaceRev(),
				} satisfies SyncAuthorization;
			},
			listSpaceWriters: async () => {
				this.reads.push("listWriters");
				return this.log.length === 0
					? []
					: ([
							{ repo: WRITER, repoRev: this.writerRev() },
						] satisfies SpaceWriter[]);
			},
			readSpaceRepo: async () => {
				this.reads.push("getRepo");
				this.failIfGone();
				return this.since(undefined);
			},
			readSpaceOps: async (_space, _writer, since) => {
				this.reads.push("listRepoOps");
				this.failIfGone();
				return this.since(since);
			},
		};
	}

	// The writer writes a record; returns the notification the host would send
	write(rkey: string): SpaceUpdate {
		const prevSpaceRev = this.spaceRev();
		this.revision++;
		this.spaceRevision++;
		this.log.push({
			rev: this.writerRev(),
			change: {
				action: "create",
				author: WRITER,
				collection: COLLECTION,
				rkey,
				record: { $type: COLLECTION, rkey } as unknown as TypedObject,
				space: SPACE,
			},
		});
		return {
			$type: "com.atproto.space.defs#repoWrite",
			repo: WRITER,
			repoRev: this.writerRev(),
			spaceRev: this.spaceRev() as string,
			...(prevSpaceRev === undefined ? {} : { prevSpaceRev }),
		};
	}

	// Send a notification to the registered endpoint, as the host does
	notify(update: SpaceUpdate, token = this.registered?.token): void {
		this.receiver.notifySpaceUpdate({ space: SPACE, token, update });
	}

	private failIfGone(): void {
		if (this.gone) {
			throw new WriterGoneError(`RepoNotFound ${WRITER}`);
		}
	}

	private writerRev(): string {
		return `w${String(this.revision).padStart(4, "0")}`;
	}

	private spaceRev(): string | undefined {
		return this.spaceRevision === 0
			? undefined
			: `s${String(this.spaceRevision).padStart(4, "0")}`;
	}

	private since(rev: string | undefined): WriterSync {
		return {
			revision: this.writerRev(),
			changes: this.log
				.filter((entry) => rev === undefined || entry.rev > rev)
				.map((entry) => entry.change),
		};
	}
}

function world(options: { gapGraceMs?: number } = {}) {
	const receiver = new SpaceNotificationReceiver();
	const host = new StandInHost(receiver);
	const errors: unknown[] = [];
	const sync = new SpaceSync({
		endpoint: ENDPOINT,
		notifications: receiver,
		resyncIntervalMs: HOUR_MS,
		gapGraceMs: options.gapGraceMs ?? 20,
		onError: (error) => errors.push(error),
	});
	return { receiver, host, sync, errors };
}

// Follow SPACE as an account; the rkeys it received
async function follow(
	sync: SpaceSync,
	host: StandInHost,
	account: Did,
): Promise<{ seen: string[]; stop: () => void }> {
	const seen: string[] = [];
	const stop = await sync.follow(host.reader(account), SPACE, (change) =>
		seen.push(change.rkey),
	);
	return { seen, stop };
}

const settle = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

const RIDER = "did:plc:rider" as Did;
const TAXI = "did:plc:taxi" as Did;
const LOSER = "did:plc:loser" as Did;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

test("one account carries the registration; each change is read once for every account", async (t) => {
	const { host, sync, errors } = world();
	t.after(() => sync.stop());
	host.members.add(RIDER).add(TAXI);
	host.write("a");

	const rider = await follow(sync, host, RIDER);
	const taxi = await follow(sync, host, TAXI);
	assert.deepEqual(
		host.authorizations.map(({ account, target }) => [account, !!target]),
		[
			[RIDER, true],
			[TAXI, false],
		],
	);
	assert.equal(host.registered?.endpoint, ENDPOINT);
	// The first read is the rider's; the taxi got the records the process already had
	assert.deepEqual(host.reads, ["listWriters", "getRepo"]);
	assert.deepEqual(rider.seen, ["a"]);
	assert.deepEqual(taxi.seen, ["a"]);

	host.notify(host.write("b"));
	await settle();
	assert.deepEqual(host.reads, ["listWriters", "getRepo", "listRepoOps"]);
	assert.deepEqual(rider.seen, ["a", "b"]);
	assert.deepEqual(taxi.seen, ["a", "b"]);
	assert.deepEqual(errors, []);
});

test("an account refused while another one follows does not carry the registration away", async (t) => {
	const { host, sync, errors } = world();
	t.after(() => sync.stop());
	host.members.add(RIDER);
	const rider = await follow(sync, host, RIDER);

	await assert.rejects(follow(sync, host, LOSER), SpaceAccessDeniedError);
	assert.equal(host.authorizations.at(-1)?.target, undefined);
	assert.equal(host.registered?.endpoint, ENDPOINT);

	host.notify(host.write("a"));
	await settle();
	assert.deepEqual(rider.seen, ["a"]);
	assert.deepEqual(errors, []);
});

test("concurrent first follows register the space once", async (t) => {
	const { host, sync } = world();
	t.after(() => sync.stop());
	host.members.add(RIDER).add(TAXI);
	await Promise.all([
		follow(sync, host, RIDER),
		follow(sync, host, TAXI),
		assert.rejects(follow(sync, host, LOSER), SpaceAccessDeniedError),
	]);
	assert.equal(
		host.authorizations.filter(({ target }) => target !== undefined).length,
		1,
	);
	assert.notEqual(host.registered, undefined);
});

test("when the registering account stops following, another one registers the space again", async (t) => {
	const { host, sync, errors } = world();
	t.after(() => sync.stop());
	host.members.add(RIDER).add(TAXI);
	const rider = await follow(sync, host, RIDER);
	const taxi = await follow(sync, host, TAXI);

	rider.stop();
	host.registered = undefined;
	await settle();
	assert.deepEqual(host.authorizations.at(-1), {
		account: TAXI,
		target: host.registered,
	});
	host.notify(host.write("a"));
	await settle();
	assert.deepEqual(taxi.seen, ["a"]);
	assert.deepEqual(rider.seen, []);
	assert.deepEqual(errors, []);
});

test("an expired registration is renewed, and what was not notified meanwhile is read", async (t) => {
	const { host, sync, errors } = world();
	t.after(() => sync.stop());
	host.members.add(RIDER);
	const rider = await follow(sync, host, RIDER);
	const token = host.registered?.token;
	host.registered = undefined;

	// Written while nobody was registered; the host sends an expiry notice in its place
	host.write("missed");
	host.notify(
		{ $type: "com.atproto.space.notifySpaceUpdate#registrationExpired" },
		token,
	);
	await settle();
	assert.equal((host.registered as NotifyTarget | undefined)?.token, token);
	assert.deepEqual(rider.seen, ["missed"]);
	assert.deepEqual(errors, []);
});

test("a lost notification shows as a gap in the space revisions, and the space is listed again", async (t) => {
	const { host, sync, errors } = world();
	t.after(() => sync.stop());
	host.members.add(RIDER);
	const rider = await follow(sync, host, RIDER);

	host.write("lost");
	host.write("second");
	const third = host.write("third");
	host.notify(third);
	await settle(50);
	assert.deepEqual(rider.seen, ["lost", "second", "third"]);
	// The notified writer at once, then the whole space after the grace period: nothing new
	assert.deepEqual(host.reads, ["listWriters", "getRepo", "listWriters"]);
	assert.deepEqual(errors, []);
});

test("notifications that arrive out of order are not taken for a gap", async (t) => {
	const { host, sync, errors } = world({ gapGraceMs: 30 });
	t.after(() => sync.stop());
	host.members.add(RIDER);
	const rider = await follow(sync, host, RIDER);

	const first = host.write("a");
	const second = host.write("b");
	host.notify(second);
	host.notify(first);
	await settle(60);
	assert.deepEqual(rider.seen, ["a", "b"]);
	assert.equal(host.reads.filter((read) => read === "listWriters").length, 1);
	assert.deepEqual(errors, []);
});

test("a deleted space ends every watch", async (t) => {
	const { host, sync, errors } = world();
	t.after(() => sync.stop());
	host.members.add(RIDER);
	await follow(sync, host, RIDER);
	host.notify({ $type: "com.atproto.space.notifySpaceUpdate#spaceDeleted" });
	await settle();
	assert.equal(sync.followedSpaces, 0);
	assert.equal(errors.length, 1);
	assert.ok(errors[0] instanceof SpaceAccessDeniedError);
});

test("a writer whose account was deleted is skipped, and its records are handed on as deleted", async (t) => {
	// Gone before the space is first read: following it still works
	{
		const { host, sync, errors } = world();
		t.after(() => sync.stop());
		host.members.add(RIDER);
		host.write("r1");
		host.gone = true;
		const { seen } = await follow(sync, host, RIDER);
		assert.deepEqual(seen, []);
		assert.deepEqual(errors, []);
	}

	// Gone while followed: its records go, as deletes, and it is not read again at that revision
	const { host, sync, errors } = world();
	t.after(() => sync.stop());
	host.members.add(RIDER);
	host.write("r1");
	const changes: string[] = [];
	await sync.follow(host.reader(RIDER), SPACE, (change) =>
		changes.push(`${change.action} ${change.rkey}`),
	);
	const update = host.write("r2");
	host.gone = true;
	host.notify(update);
	await settle();
	assert.deepEqual(changes, ["create r1", "delete r1"]);
	const reads = host.reads.length;
	host.notify(update);
	await settle();
	assert.equal(host.reads.length, reads);
	assert.deepEqual(errors, []);
});

test("the receiver confirms only registrations it issued, and ignores notifications it does not know", () => {
	const receiver = new SpaceNotificationReceiver();
	const updates: SpaceUpdate[] = [];
	const stop = receiver.register(SPACE, "token", (update) =>
		updates.push(update),
	);
	assert.deepEqual(
		receiver.confirmRegistration({
			space: SPACE,
			token: "token",
			challenge: "abc",
		}),
		{ challenge: "abc" },
	);
	assert.throws(
		() =>
			receiver.confirmRegistration({
				space: SPACE,
				token: "other",
				challenge: "abc",
			}),
		NotificationRefused,
	);
	assert.throws(
		() =>
			receiver.confirmRegistration({
				space: "at:space/did:plc:x/t/k",
				token: "token",
				challenge: "abc",
			}),
		NotificationRefused,
	);
	const update: SpaceUpdate = {
		$type: "com.atproto.space.notifySpaceUpdate#spaceDeleted",
	};
	receiver.notifySpaceUpdate({ space: SPACE, token: "other", update });
	receiver.notifySpaceUpdate({ space: SPACE, token: "token", update });
	stop();
	receiver.notifySpaceUpdate({ space: SPACE, token: "token", update });
	assert.deepEqual(updates, [update]);
});
