import { randomBytes } from "node:crypto";
import {
	type RecordChange,
	SpaceAccessDeniedError,
	WriterGoneError,
} from "../../interfaces/internal/atproto_gateway.js";
import type { RevisionStore } from "../../interfaces/internal/stores.js";
import type { Did, SpaceRef } from "../../interfaces/internal/types.js";

// Following spaces by push (Spaces public beta, ADR-016): the space host calls us when a writer's
// repo in a followed space changes (com.atproto.space.notifySpaceUpdate), and only then do we read
// that writer's new operations. No polling.
//
// One SpaceSync is shared by every account of a process that follows spaces: the demo runner's
// taxis, riders and protocol log, or the coordinator. Per space it
// - keeps one registration with the space host (one endpoint and token), carried by one of the
//   accounts that follow the space (the registrar), renewed before it expires
// - reads each change once, with any account that may read the space, and hands it to every
//   account that follows the space
// - keeps the space's current records, for an account that follows the space later
// Each account still asks the space host for access itself (authorizeSync), when it starts to
// follow and again before its credential expires: that is its access check, and a refusal ends its
// watch. Only the registrar's request carries the notification target, because the space host
// withdraws the registration a refused request carries.
//
// A notification only says which repo changed, so a lost one costs time, not data: a gap in the
// space revisions it carries makes us list the space again, and every resyncIntervalMs each space
// is listed again anyway. A writer whose repo is gone (its account deleted) stays listed by the
// space host; its records are dropped, as deleted, and it is not read again until it is listed at
// another revision.
// Used by: network/at_gateway_pds.ts (PdsGateway.watchSpace with PdsGatewayOptions.sync)

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Types
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Where the space host sends notifications, and the secret it sends with them
export interface NotifyTarget {
	endpoint: string;
	token: string;
}

// What the space host granted: until when (ms since 1970), and the space's revision at that point
// (any later change is notified, if the request registered a target)
export interface SyncAuthorization {
	expiresAtMs: number;
	spaceRev?: string;
}

// A writer of a space as the space host lists it; one that left the writer set has no revision
export interface SpaceWriter {
	repo: Did;
	repoRev?: string;
}

// What a read of one writer gave: its revision now, and the changes up to it
export interface WriterSync {
	revision: string;
	changes: RecordChange[];
}

// What SpaceSync needs of an account's gateway to read a space for it (PdsGateway)
export interface SpaceReader {
	readonly did: Did;
	// Ask the space host for read access, and with a target, register it for notifications.
	// Rejects with SpaceAccessDeniedError if refused
	authorizeSync(
		space: SpaceRef,
		target?: NotifyTarget,
	): Promise<SyncAuthorization>;
	listSpaceWriters(space: SpaceRef): Promise<SpaceWriter[]>;
	// A writer's whole repo (first read), or its operations since a revision
	readSpaceRepo(space: SpaceRef, writer: Did): Promise<WriterSync>;
	readSpaceOps(
		space: SpaceRef,
		writer: Did,
		since: string,
	): Promise<WriterSync>;
}

// What the space host notifies (com.atproto.space.notifySpaceUpdate#update)
export type SpaceUpdate =
	| {
			$type: "com.atproto.space.defs#repoWrite";
			repo: Did;
			repoRev: string;
			spaceRev: string;
			prevSpaceRev?: string;
	  }
	| {
			$type: "com.atproto.space.defs#repoRemoved";
			repo: Did;
			spaceRev: string;
			prevSpaceRev?: string;
	  }
	| { $type: "com.atproto.space.notifySpaceUpdate#spaceDeleted" }
	| {
			$type: "com.atproto.space.notifySpaceUpdate#registrationExpired";
			spaceRev?: string;
	  };

export interface SpaceSyncOptions {
	// URL the space hosts call (https in a deployment: the PDS refuses private addresses unless it
	// runs in dev mode). Its /xrpc/com.atproto.space.* calls must reach `notifications`
	endpoint: string;
	// Routes the space hosts' calls to this SpaceSync; one receiver can serve several
	notifications: SpaceNotificationReceiver;
	// Lets a space resume after a restart from the revisions read before; without one, every
	// space is read from the start
	revisionStore?: RevisionStore;
	// Every this many ms each followed space is listed again, in case a notification was lost
	resyncIntervalMs?: number;
	// An account renews its access this long before its credential expires
	renewMarginMs?: number;
	// How long a notification may wait for the one before it (they can arrive out of order) before
	// the space is listed again
	gapGraceMs?: number;
	// Failures in the background: a read, a renewal, a watch that ended
	onError?(error: unknown): void;
}

const DEFAULT_RESYNC_INTERVAL_MS = 60_000;
const DEFAULT_RENEW_MARGIN_MS = 60_000;
const DEFAULT_GAP_GRACE_MS = 2_000;
// A renewal that failed for another reason than a refusal is tried again after this long
const RENEW_RETRY_MS = 10_000;
// Space revisions remembered per space, to tell a reordered notification from a lost one
const SEEN_REVISIONS = 256;

// One account following a space
interface Watcher {
	reader: SpaceReader;
	onChange(change: RecordChange): void;
	active: boolean;
	renewal?: ReturnType<typeof setTimeout>;
}

// What this process knows of one followed space
interface FollowedSpace {
	space: SpaceRef;
	target: NotifyTarget;
	watchers: Set<Watcher>;
	// Accounts whose follow has not finished yet; the space stays while there are any
	joining: number;
	// The account whose authorization carries the registration, and one being registered
	registrar?: Watcher;
	registering?: Promise<void>;
	// The latest revision read per writer
	revisions: Map<Did, string>;
	// Space revisions seen (notified, or answered on registering), and those named as the one
	// before a notified one but not seen yet. A gap counts once the space is registered: the
	// registration's answer gives its revision then, if it has one
	registeredOnce: boolean;
	seen: Set<string>;
	missing: Set<string>;
	gapTimer?: ReturnType<typeof setTimeout>;
	// Every record now in the space, for an account that follows it later
	records: Map<string, RecordChange>;
	synced: boolean;
	// Reads and hand-overs of this space run one after another
	queue: Promise<void>;
	unregister(): void;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Space sync
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export class SpaceSync {
	private readonly spaces = new Map<SpaceRef, FollowedSpace>();
	private readonly resyncTimer: ReturnType<typeof setInterval>;
	private stopped = false;

	constructor(private readonly options: SpaceSyncOptions) {
		this.resyncTimer = setInterval(
			() => this.resyncAll(),
			options.resyncIntervalMs ?? DEFAULT_RESYNC_INTERVAL_MS,
		);
		this.resyncTimer.unref?.();
	}

	// Spaces followed now, for tests and measurements
	get followedSpaces(): number {
		return this.spaces.size;
	}

	// Follow a space for one account: its access first, then every record now in the space, then
	// each change as it is notified. Same contract as AtprotoGateway.watchSpace
	async follow(
		reader: SpaceReader,
		space: SpaceRef,
		onChange: (change: RecordChange) => void,
	): Promise<() => void> {
		if (this.stopped) {
			throw new Error("SpaceSync stopped");
		}
		const followed = this.spaceOf(space);
		followed.joining++;
		const watcher: Watcher = { reader, onChange, active: true };
		try {
			// 1. The account's own access; the first account also registers the space
			const { expiresAtMs } = await this.authorize(followed, watcher);

			// 2. In the space's queue: read it if nobody has yet, then hand over what it holds
			await this.enqueue(followed, async () => {
				if (!followed.synced) {
					await this.resync(followed, reader);
					followed.synced = true;
				}
				for (const change of followed.records.values()) {
					onChange(change);
				}
				followed.watchers.add(watcher);
			});
			this.scheduleRenewal(followed, watcher, expiresAtMs);
		} catch (error) {
			this.endWatcher(followed, watcher);
			throw error;
		} finally {
			followed.joining--;
			this.forgetIfUnused(followed);
		}
		return () => {
			this.endWatcher(followed, watcher);
			this.forgetIfUnused(followed);
		};
	}

	// Stop every watch and timer; the registrations lapse with their credentials
	stop(): void {
		this.stopped = true;
		clearInterval(this.resyncTimer);
		for (const followed of this.spaces.values()) {
			for (const watcher of [...followed.watchers]) {
				this.endWatcher(followed, watcher);
			}
			clearTimeout(followed.gapTimer);
			followed.unregister();
		}
		this.spaces.clear();
	}

	// * * * * * * * * * * * * * * * * * *
	// Access and registration
	// * * * * * * * * * * * * * * * * * *

	// One account's authorization. While no account carries the registration, this one does; while
	// another is registering, wait for it, so that at most one request at a time carries the target
	private async authorize(
		followed: FollowedSpace,
		watcher: Watcher,
	): Promise<SyncAuthorization> {
		while (followed.registering !== undefined) {
			await followed.registering;
		}
		if (followed.registrar?.active) {
			return watcher.reader.authorizeSync(followed.space);
		}
		let resolveRegistering = () => {};
		followed.registering = new Promise((resolve) => {
			resolveRegistering = resolve;
		});
		try {
			const authorization = await watcher.reader.authorizeSync(
				followed.space,
				followed.target,
			);
			followed.registrar = watcher;
			followed.registeredOnce = true;
			this.saw(followed, authorization.spaceRev);
			return authorization;
		} finally {
			followed.registering = undefined;
			resolveRegistering();
		}
	}

	// Register the space again with the first account that may still read it, then catch up on
	// what was not notified meanwhile. Runs in the space's queue
	private async reregister(followed: FollowedSpace): Promise<void> {
		for (const watcher of [...followed.watchers]) {
			if (!watcher.active) {
				continue;
			}
			followed.registrar = undefined;
			try {
				const { expiresAtMs } = await this.authorize(followed, watcher);
				clearTimeout(watcher.renewal);
				this.scheduleRenewal(followed, watcher, expiresAtMs);
			} catch (error) {
				this.refused(followed, watcher, error);
				continue;
			}
			await this.resync(followed, watcher.reader);
			return;
		}
	}

	// Renew the account's access before its credential expires (the registrar's renewal also renews
	// the registration); a refusal ends its watch
	private scheduleRenewal(
		followed: FollowedSpace,
		watcher: Watcher,
		expiresAtMs: number,
	): void {
		if (!watcher.active) {
			return;
		}
		const margin = this.options.renewMarginMs ?? DEFAULT_RENEW_MARGIN_MS;
		const delayMs = Math.max(1_000, expiresAtMs - margin - Date.now());
		watcher.renewal = setTimeout(() => {
			if (!watcher.active) {
				return;
			}
			const registrar = followed.registrar === watcher;
			watcher.reader
				.authorizeSync(followed.space, registrar ? followed.target : undefined)
				.then(
					(authorization) => {
						if (registrar) {
							this.saw(followed, authorization.spaceRev);
						}
						this.scheduleRenewal(followed, watcher, authorization.expiresAtMs);
					},
					(error: unknown) => {
						if (!(error instanceof SpaceAccessDeniedError)) {
							this.reportError(error);
							this.scheduleRenewal(
								followed,
								watcher,
								Date.now() + margin + RENEW_RETRY_MS,
							);
							return;
						}
						this.refused(followed, watcher, error);
						this.forgetIfUnused(followed);
					},
				);
		}, delayMs);
		watcher.renewal.unref?.();
	}

	// An account that may no longer read the space stops following it. If it carried the
	// registration (which the refusal withdrew), another account registers the space again
	private refused(
		followed: FollowedSpace,
		watcher: Watcher,
		error: unknown,
	): void {
		this.endWatcher(followed, watcher);
		this.reportError(error);
	}

	private endWatcher(followed: FollowedSpace, watcher: Watcher): void {
		watcher.active = false;
		clearTimeout(watcher.renewal);
		followed.watchers.delete(watcher);
		if (
			followed.registrar === watcher &&
			followed.watchers.size > 0 &&
			!this.stopped
		) {
			followed.registrar = undefined;
			this.enqueue(followed, () => this.reregister(followed)).catch((error) =>
				this.reportError(error),
			);
		}
	}

	// * * * * * * * * * * * * * * * * * *
	// Notifications
	// * * * * * * * * * * * * * * * * * *

	// A notification for one of our spaces (SpaceNotificationReceiver checked its token)
	private onUpdate(followed: FollowedSpace, update: SpaceUpdate): void {
		switch (update.$type) {
			case "com.atproto.space.defs#repoWrite":
			case "com.atproto.space.defs#repoRemoved":
				this.sequence(followed, update.spaceRev, update.prevSpaceRev);
				if (update.$type === "com.atproto.space.defs#repoRemoved") {
					return;
				}
				this.enqueue(followed, async () => {
					if (
						followed.synced &&
						followed.revisions.get(update.repo) !== update.repoRev
					) {
						await this.withReader(followed, (reader) =>
							this.readWriter(followed, reader, update.repo, update.repoRev),
						);
					}
				}).catch((error) => this.reportError(error));
				return;
			case "com.atproto.space.notifySpaceUpdate#registrationExpired":
				// Sent in place of an update: register again, then catch up
				this.enqueue(followed, () => this.reregister(followed)).catch((error) =>
					this.reportError(error),
				);
				return;
			case "com.atproto.space.notifySpaceUpdate#spaceDeleted":
				for (const watcher of [...followed.watchers]) {
					this.refused(
						followed,
						watcher,
						new SpaceAccessDeniedError(`Space deleted: ${followed.space}`),
					);
				}
				this.forgetIfUnused(followed);
				return;
		}
	}

	// Track the space's revisions: one whose predecessor is not seen within gapGraceMs means a lost
	// notification, so the space is listed again
	private sequence(
		followed: FollowedSpace,
		spaceRev: string,
		prevSpaceRev: string | undefined,
	): void {
		this.saw(followed, spaceRev);
		if (
			prevSpaceRev === undefined ||
			!followed.registeredOnce ||
			followed.seen.has(prevSpaceRev)
		) {
			return;
		}
		followed.missing.add(prevSpaceRev);
		followed.gapTimer ??= setTimeout(() => {
			followed.gapTimer = undefined;
			if (followed.missing.size === 0) {
				return;
			}
			followed.missing.clear();
			this.enqueue(followed, async () => {
				if (followed.synced) {
					await this.withReader(followed, (reader) =>
						this.resync(followed, reader),
					);
				}
			}).catch((error) => this.reportError(error));
		}, this.options.gapGraceMs ?? DEFAULT_GAP_GRACE_MS);
		followed.gapTimer.unref?.();
	}

	private saw(followed: FollowedSpace, spaceRev: string | undefined): void {
		if (spaceRev === undefined) {
			return;
		}
		followed.missing.delete(spaceRev);
		followed.seen.add(spaceRev);
		if (followed.seen.size > SEEN_REVISIONS) {
			const oldest = followed.seen.values().next().value;
			if (oldest !== undefined) {
				followed.seen.delete(oldest);
			}
		}
	}

	// * * * * * * * * * * * * * * * * * *
	// Reading
	// * * * * * * * * * * * * * * * * * *

	// List the writers and read each one that moved on since we last read it
	private async resync(
		followed: FollowedSpace,
		reader: SpaceReader,
	): Promise<void> {
		for (const writer of await reader.listSpaceWriters(followed.space)) {
			if (
				writer.repoRev !== undefined &&
				followed.revisions.get(writer.repo) !== writer.repoRev
			) {
				await this.readWriter(followed, reader, writer.repo, writer.repoRev);
			}
		}
	}

	// Read one writer: its new operations, or its whole repo the first time (unless the revision
	// store knows where this process stopped), and hand the changes on. listedRevision: the
	// writer's revision as the space host listed or notified it
	private async readWriter(
		followed: FollowedSpace,
		reader: SpaceReader,
		writer: Did,
		listedRevision?: string,
	): Promise<void> {
		const since =
			followed.revisions.get(writer) ??
			(await this.options.revisionStore?.get(followed.space, writer));
		let sync: WriterSync;
		try {
			sync =
				since === undefined
					? await reader.readSpaceRepo(followed.space, writer)
					: await reader.readSpaceOps(followed.space, writer, since);
		} catch (error) {
			if (!(error instanceof WriterGoneError)) {
				throw error;
			}
			this.writerGone(followed, writer, listedRevision);
			return;
		}
		for (const change of sync.changes) {
			const key = `${change.author} ${change.collection} ${change.rkey}`;
			if (change.action === "delete") {
				followed.records.delete(key);
			} else {
				followed.records.set(key, { ...change, action: "create" });
			}
			for (const watcher of followed.watchers) {
				if (!watcher.active) {
					continue;
				}
				try {
					watcher.onChange(change);
				} catch (error) {
					this.reportError(error);
				}
			}
		}
		followed.revisions.set(writer, sync.revision);
		await this.options.revisionStore?.set(
			followed.space,
			writer,
			sync.revision,
		);
	}

	// A writer whose repo is gone: each of its records is handed on as deleted, and it is read
	// again only once the space host lists it at another revision than this one
	private writerGone(
		followed: FollowedSpace,
		writer: Did,
		listedRevision: string | undefined,
	): void {
		for (const [key, change] of followed.records) {
			if (change.author !== writer) {
				continue;
			}
			followed.records.delete(key);
			const deleted: RecordChange = {
				action: "delete",
				author: writer,
				collection: change.collection,
				rkey: change.rkey,
				...(change.space === undefined ? {} : { space: change.space }),
			};
			for (const watcher of followed.watchers) {
				if (!watcher.active) {
					continue;
				}
				try {
					watcher.onChange(deleted);
				} catch (error) {
					this.reportError(error);
				}
			}
		}
		if (listedRevision !== undefined) {
			followed.revisions.set(writer, listedRevision);
		}
	}

	// Run a read with the first account that may still read the space; one refused stops following
	private async withReader(
		followed: FollowedSpace,
		read: (reader: SpaceReader) => Promise<void>,
	): Promise<void> {
		for (const watcher of [...followed.watchers]) {
			if (!watcher.active) {
				continue;
			}
			try {
				await read(watcher.reader);
				return;
			} catch (error) {
				if (!(error instanceof SpaceAccessDeniedError)) {
					throw error;
				}
				this.refused(followed, watcher, error);
			}
		}
		this.forgetIfUnused(followed);
	}

	// The safety net: list every followed space again
	private resyncAll(): void {
		for (const followed of this.spaces.values()) {
			this.enqueue(followed, async () => {
				if (followed.synced && followed.watchers.size > 0) {
					await this.withReader(followed, (reader) =>
						this.resync(followed, reader),
					);
				}
			}).catch((error) => this.reportError(error));
		}
	}

	// * * * * * * * * * * * * * * * * * *
	// Bookkeeping
	// * * * * * * * * * * * * * * * * * *

	// A space nobody follows is dropped; its registration lapses with the registrar's credential
	private forgetIfUnused(followed: FollowedSpace): void {
		if (
			followed.watchers.size === 0 &&
			followed.joining === 0 &&
			this.spaces.get(followed.space) === followed
		) {
			this.spaces.delete(followed.space);
			clearTimeout(followed.gapTimer);
			followed.unregister();
		}
	}

	// The state of a space, created with a fresh token on first use
	private spaceOf(space: SpaceRef): FollowedSpace {
		const existing = this.spaces.get(space);
		if (existing !== undefined) {
			return existing;
		}
		const token = randomBytes(24).toString("base64url");
		const followed: FollowedSpace = {
			space,
			target: { endpoint: this.options.endpoint, token },
			watchers: new Set(),
			joining: 0,
			revisions: new Map(),
			registeredOnce: false,
			seen: new Set(),
			missing: new Set(),
			records: new Map(),
			synced: false,
			queue: Promise.resolve(),
			unregister: () => {},
		};
		followed.unregister = this.options.notifications.register(
			space,
			token,
			(update) => this.onUpdate(followed, update),
		);
		this.spaces.set(space, followed);
		return followed;
	}

	private enqueue(
		followed: FollowedSpace,
		step: () => Promise<void>,
	): Promise<void> {
		const next = followed.queue.then(step);
		followed.queue = next.catch(() => {});
		return next;
	}

	private reportError(error: unknown): void {
		(this.options.onError ?? console.error)(error);
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Notification receiver
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The two calls a space host makes to a syncer's endpoint, routed by token. Served over HTTP by
// the coordinator's XRPC server and by startSpaceNotificationServer
export class SpaceNotificationReceiver {
	private readonly byToken = new Map<
		string,
		{ space: SpaceRef; onUpdate(update: SpaceUpdate): void }
	>();

	// Expect calls for this space with this token; returns how to stop
	register(
		space: SpaceRef,
		token: string,
		onUpdate: (update: SpaceUpdate) => void,
	): () => void {
		const entry = { space, onUpdate };
		this.byToken.set(token, entry);
		return () => {
			if (this.byToken.get(token) === entry) {
				this.byToken.delete(token);
			}
		};
	}

	// com.atproto.space.confirmRegistration: the space host checks that we asked to be registered,
	// by having us echo its challenge for a token we issued for this space
	confirmRegistration(input: unknown): { challenge: string } {
		const { space, token, challenge } = (input ?? {}) as Record<
			string,
			unknown
		>;
		const entry =
			typeof token === "string" ? this.byToken.get(token) : undefined;
		if (
			entry === undefined ||
			entry.space !== space ||
			typeof challenge !== "string"
		) {
			throw new NotificationRefused("Unknown registration");
		}
		return { challenge };
	}

	// com.atproto.space.notifySpaceUpdate: a change to a space we follow. A token we no longer know
	// (a space nobody here follows any more) is accepted and ignored; its registration lapses
	notifySpaceUpdate(input: unknown): void {
		const { space, token, update } = (input ?? {}) as Record<string, unknown>;
		const entry =
			typeof token === "string" ? this.byToken.get(token) : undefined;
		if (
			entry === undefined ||
			entry.space !== space ||
			typeof update !== "object" ||
			update === null
		) {
			return;
		}
		entry.onUpdate(update as SpaceUpdate);
	}
}

// A call the receiver refuses (answered 400 InvalidRequest)
export class NotificationRefused extends Error {}
