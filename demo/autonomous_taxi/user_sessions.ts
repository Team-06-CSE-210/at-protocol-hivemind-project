import { randomBytes, timingSafeEqual } from "node:crypto";
import type { PageGate } from "./event_stream.js";

// The people signed in to the demo page, each with a rider of their own. They sign in with the
// demo's user and password (DEMO_USER, DEMO_PASSWORD; without a password set, as on a laptop,
// anyone may) and a name for the session. A name taken already gets the first free number:
// Thomas, Thomas1, Thomas2. A session is a random token in a cookie (event_stream.ts); it ends when
// its person signs out, or after config.idleMs without a request while no ride of theirs is under
// way, or when the runner stops (close), and its rider is taken down (run_demo.ts deletes the
// account). The people with a page
// open count as present; a page that closes counts for config.pageGoneMs longer, so a reload does
// not count as leaving.
// Used by: run_demo.ts, event_stream.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Environment variables of the sign-in, as Caddy had them for its password prompt
export const SIGN_IN_USER_VARIABLE = "DEMO_USER";
export const SIGN_IN_PASSWORD_VARIABLE = "DEMO_PASSWORD";
const DEFAULT_USER = "hivemind";
// Bytes of a session token
const TOKEN_BYTES = 24;
// The sign-in's answer while the runner stops (close)
const STOPPING = "The demo is restarting; sign in again in a minute";
// What a name may hold: letters, digits, spaces, dots, dashes and underscores
const NAME_PATTERN = /^[\p{L}\p{N} ._-]+$/u;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Sessions
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// DemoConfig.users
export interface UsersConfig {
	// People signed in at once at most, each with an account of their own
	maxUsers: number;
	// Characters a session's name may have at most
	maxNameLength: number;
	// A session ends after this long without a request, unless a ride of its rider is under way
	idleMs: number;
	// How often the sessions are looked over for that
	sweepMs: number;
	// A page that closed counts as present this much longer: a reload is no leaving
	pageGoneMs: number;
	// A refused sign-in is answered this much later, so passwords cannot be tried quickly
	refusalDelayMs: number;
}

// What the sign-in form posts
export interface SignInForm {
	user: string;
	password: string;
	name: string;
}

// A sign-in that cannot be had, with the HTTP status that says why
export class SignInRefusal extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export interface UserSession<R> {
	// The token in the session cookie
	id: string;
	name: string;
	rider: R;
	signedInAt: number;
	// The last request of the rider, or the sign-in
	lastRequestAt: number;
	// Pages open now
	pages: number;
}

export interface UserHooks<R> {
	// A person signed in: their rider, ready to ride; a failure refuses the sign-in
	setUp(id: string, name: string): Promise<R>;
	// A session ended: take its rider down
	tearDown(session: UserSession<R>): Promise<void>;
	// Whether a ride of the rider is under way; such a session never ends for being idle
	busy(rider: R): boolean;
	// The number of people with a page open changed
	onPresent(count: number): void;
	// A session ended: its pages learn why (event_stream.ts closes them)
	onEnded(id: string, reason: string): void;
	onError(error: unknown): void;
}

export class UserSessions<R> implements PageGate {
	private readonly sessions = new Map<string, UserSession<R>>();
	// Names being set up, so two sign-ins at once do not take the same one
	private readonly reserved = new Set<string>();
	// Sessions whose last page closed, until it counts as gone
	private readonly leaving = new Map<string, ReturnType<typeof setTimeout>>();
	private sweeper?: ReturnType<typeof setInterval>;
	private lastPresent = 0;
	// Set once the runner stops (close): no one signs in any more
	private closing = false;
	// Sign-ins whose rider is being set up, which close waits for
	private readonly settingUp = new Set<Promise<unknown>>();

	constructor(
		private readonly config: UsersConfig,
		private readonly credentials: { user: string; password?: string },
		private readonly hooks: UserHooks<R>,
		private readonly now: () => number = Date.now,
	) {}

	// The sign-in the environment sets; without a password anyone may sign in
	static credentialsFrom(
		environment: Readonly<Record<string, string | undefined>>,
	): { user: string; password?: string } {
		const user = environment[SIGN_IN_USER_VARIABLE];
		const password = environment[SIGN_IN_PASSWORD_VARIABLE];
		return {
			user: user === undefined || user === "" ? DEFAULT_USER : user,
			...(password === undefined || password === "" ? {} : { password }),
		};
	}

	// People with a page open (or closed less than pageGoneMs ago)
	get present(): number {
		let count = 0;
		for (const session of this.sessions.values()) {
			if (session.pages > 0 || this.leaving.has(session.id)) {
				count++;
			}
		}
		return count;
	}

	get all(): UserSession<R>[] {
		return [...this.sessions.values()];
	}

	// The session of a cookie's token, if it runs
	get(id: string | undefined): UserSession<R> | undefined {
		return id === undefined ? undefined : this.sessions.get(id);
	}

	has(id: string): boolean {
		return this.sessions.has(id);
	}

	// The person signs out
	signOut(id: string, reason = "Signed out"): Promise<void> {
		return this.end(id, reason);
	}

	// Look over the sessions every sweepMs from now on
	start(): void {
		this.sweeper ??= setInterval(() => this.sweep(), this.config.sweepMs);
		this.sweeper.unref?.();
	}

	// The runner stops: no one signs in any more, and every session ends as a sign-out ends it,
	// its rider taken down. Resolves once all are down, those still being set up included
	async close(reason: string): Promise<void> {
		this.closing = true;
		this.stop();
		await Promise.allSettled([...this.settingUp]);
		await Promise.allSettled(
			[...this.sessions.keys()].map((id) => this.end(id, reason)),
		);
	}

	// Stop looking; the sessions stay as they are
	stop(): void {
		clearInterval(this.sweeper);
		this.sweeper = undefined;
		for (const timer of this.leaving.values()) {
			clearTimeout(timer);
		}
		this.leaving.clear();
	}

	// Sign in with the posted form: the session's token and name, or a SignInRefusal
	async signIn(posted: unknown): Promise<{ id: string; name: string }> {
		if (this.closing) {
			throw new SignInRefusal(503, STOPPING);
		}
		const form = formOf(posted);
		if (!this.allowed(form)) {
			await new Promise((resolve) =>
				setTimeout(resolve, this.config.refusalDelayMs),
			);
			throw new SignInRefusal(401, "Wrong user or password");
		}
		const wanted = nameOf(form.name, this.config.maxNameLength);
		if (this.sessions.size + this.reserved.size >= this.config.maxUsers) {
			throw new SignInRefusal(
				503,
				`The demo has room for ${this.config.maxUsers} people at once; try again later`,
			);
		}
		const name = this.freeName(wanted);
		this.reserved.add(name.toLowerCase());
		const signingIn = this.startSession(name);
		this.settingUp.add(signingIn);
		try {
			return await signingIn;
		} finally {
			this.settingUp.delete(signingIn);
			this.reserved.delete(name.toLowerCase());
		}
	}

	// Set up a session's rider and keep the session; one set up while the runner stopped is taken
	// down again at once
	private async startSession(
		name: string,
	): Promise<{ id: string; name: string }> {
		const id = randomBytes(TOKEN_BYTES).toString("base64url");
		let rider: R;
		try {
			rider = await this.hooks.setUp(id, name);
		} catch (error) {
			if (error instanceof SignInRefusal) {
				throw error;
			}
			this.hooks.onError(error);
			throw new SignInRefusal(
				503,
				`Your rider could not be set up: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const at = this.now();
		const session: UserSession<R> = {
			id,
			name,
			rider,
			signedInAt: at,
			lastRequestAt: at,
			pages: 0,
		};
		if (this.closing) {
			await this.hooks
				.tearDown(session)
				.catch((error) => this.hooks.onError(error));
			throw new SignInRefusal(503, STOPPING);
		}
		this.sessions.set(id, session);
		return { id, name };
	}

	// The rider of a session made a request: the session is not idle
	touch(id: string): void {
		const session = this.sessions.get(id);
		if (session !== undefined) {
			session.lastRequestAt = this.now();
		}
	}

	// A page of the session opened or closed
	onPage(id: string, open: boolean): void {
		const session = this.sessions.get(id);
		if (session === undefined) {
			return;
		}
		session.pages = Math.max(0, session.pages + (open ? 1 : -1));
		clearTimeout(this.leaving.get(id));
		this.leaving.delete(id);
		if (!open && session.pages === 0) {
			const timer = setTimeout(() => {
				this.leaving.delete(id);
				this.countPresent();
			}, this.config.pageGoneMs);
			timer.unref?.();
			this.leaving.set(id, timer);
		}
		this.countPresent();
	}

	// End a session: its pages learn why, its rider is taken down
	async end(id: string, reason: string): Promise<void> {
		const session = this.sessions.get(id);
		if (session === undefined) {
			return;
		}
		this.sessions.delete(id);
		clearTimeout(this.leaving.get(id));
		this.leaving.delete(id);
		this.hooks.onEnded(id, reason);
		this.countPresent();
		try {
			await this.hooks.tearDown(session);
		} catch (error) {
			this.hooks.onError(error);
		}
	}

	// End the sessions idle for idleMs, unless a ride of theirs is under way
	sweep(): void {
		const now = this.now();
		for (const session of this.sessions.values()) {
			if (
				now - session.lastRequestAt >= this.config.idleMs &&
				!this.hooks.busy(session.rider)
			) {
				this.end(
					session.id,
					`No ride requested for ${Math.round(this.config.idleMs / 60_000)} minutes: signed out`,
				).catch((error) => this.hooks.onError(error));
			}
		}
	}

	// Whether the user and password are the demo's; anyone without a password set
	private allowed({ user, password }: SignInForm): boolean {
		const expected = this.credentials.password;
		if (expected === undefined) {
			return true;
		}
		return (
			sameText(user.trim(), this.credentials.user) &&
			sameText(password, expected)
		);
	}

	// The name itself if free, else with the first free number after it, shortened where the
	// number would not fit in maxNameLength (counted in characters, as nameOf counts them)
	private freeName(wanted: string): string {
		const taken = new Set([
			...[...this.sessions.values()].map(({ name }) => name.toLowerCase()),
			...this.reserved,
		]);
		if (!taken.has(wanted.toLowerCase())) {
			return wanted;
		}
		for (let number = 1; ; number++) {
			const suffix = String(number);
			const base = [...wanted]
				.slice(0, this.config.maxNameLength - suffix.length)
				.join("")
				.trimEnd();
			const candidate = `${base}${suffix}`;
			if (!taken.has(candidate.toLowerCase())) {
				return candidate;
			}
		}
	}

	private countPresent(): void {
		const present = this.present;
		if (present !== this.lastPresent) {
			this.lastPresent = present;
			this.hooks.onPresent(present);
		}
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The posted JSON as a sign-in form, or a refusal that says what is missing
function formOf(posted: unknown): SignInForm {
	const value = posted as Record<string, unknown> | null;
	if (typeof value !== "object" || value === null) {
		throw new SignInRefusal(400, "A sign-in is a JSON object");
	}
	const { user, password, name } = value;
	if (
		typeof user !== "string" ||
		typeof password !== "string" ||
		typeof name !== "string"
	) {
		throw new SignInRefusal(
			400,
			"A sign-in needs a user, a password and a name",
		);
	}
	return { user, password, name };
}

// A session's name: trimmed, inner spaces as one, and only what NAME_PATTERN allows
function nameOf(given: string, maxLength: number): string {
	const name = given.trim().replace(/\s+/g, " ");
	if (name === "") {
		throw new SignInRefusal(400, "Choose a name for this session");
	}
	if ([...name].length > maxLength) {
		throw new SignInRefusal(400, `A name has at most ${maxLength} characters`);
	}
	if (!NAME_PATTERN.test(name)) {
		throw new SignInRefusal(
			400,
			"A name may hold letters, digits, spaces, dots, dashes and underscores",
		);
	}
	return name;
}

// Compare two secrets in a time that does not tell how much of them matched
function sameText(given: string, expected: string): boolean {
	const a = Buffer.from(given, "utf8");
	const b = Buffer.from(expected, "utf8");
	// Equal lengths for timingSafeEqual; a length that differs still compares a whole buffer
	return a.length === b.length ? timingSafeEqual(a, b) : !timingSafeEqual(b, b);
}
