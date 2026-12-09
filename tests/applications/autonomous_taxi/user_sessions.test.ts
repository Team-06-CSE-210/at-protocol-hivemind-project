import assert from "node:assert/strict";
import test from "node:test";
import {
	SignInRefusal,
	type UserHooks,
	UserSessions,
	type UsersConfig,
} from "../../../demo/autonomous_taxi/user_sessions.js";

// The people signed in to the demo page: who may sign in, what name they get, and when their
// session ends and their rider is taken down.

const CONFIG: UsersConfig = {
	maxUsers: 3,
	maxNameLength: 12,
	idleMs: 15 * 60_000,
	sweepMs: 60_000,
	pageGoneMs: 20,
	refusalDelayMs: 1,
};
const CREDENTIALS = { user: "hivemind", password: "secret" };

// Sessions whose riders are their names, a clock the test sets, and what the hooks heard
function sessions(
	credentials: { user: string; password?: string } = CREDENTIALS,
	config: UsersConfig = CONFIG,
) {
	let now = 0;
	const heard: string[] = [];
	const busy = new Set<string>();
	const hooks: UserHooks<string> = {
		setUp: async (_id, name) => {
			heard.push(`set up ${name}`);
			return name;
		},
		tearDown: async ({ rider }) => {
			heard.push(`took down ${rider}`);
		},
		busy: (rider) => busy.has(rider),
		onPresent: (count) => heard.push(`present ${count}`),
		onEnded: (_id, reason) => heard.push(`ended: ${reason}`),
		onError: (error) => heard.push(`error ${String(error)}`),
	};
	const users = new UserSessions(config, credentials, hooks, () => now);
	return {
		users,
		heard,
		busy,
		at: (ms: number) => {
			now = ms;
		},
	};
}

function form(name: string, password = "secret", user = "hivemind") {
	return { user, password, name };
}

async function refusal(signIn: Promise<unknown>): Promise<SignInRefusal> {
	try {
		await signIn;
	} catch (error) {
		assert.ok(error instanceof SignInRefusal);
		return error;
	}
	assert.fail("the sign-in was not refused");
}

test("a name taken already gets the first free number, whatever its case", async () => {
	const { users } = sessions(CREDENTIALS, { ...CONFIG, maxUsers: 10 });
	const names = [];
	for (const name of ["Thomas", "thomas", "Thomas", "  Anna   Lee "]) {
		names.push((await users.signIn(form(name))).name);
	}
	assert.deepEqual(names, ["Thomas", "thomas1", "Thomas2", "Anna Lee"]);
	// A name freed is free again
	const [first] = users.all;
	await users.signOut(first.id);
	assert.equal((await users.signIn(form("THOMAS"))).name, "THOMAS");
});

test("a numbered name stays within the longest a name may be", async () => {
	const { users } = sessions();
	assert.equal((await users.signIn(form("Alexandrinas"))).name, "Alexandrinas");
	// 12 characters at most: the number takes the last one's place
	assert.equal((await users.signIn(form("alexandrinas"))).name, "alexandrina1");
});

test("only the demo's user and password sign in; without a password set, anyone", async () => {
	const { users } = sessions();
	assert.equal(
		(await refusal(users.signIn(form("Thomas", "wrong")))).status,
		401,
	);
	assert.equal(
		(await refusal(users.signIn(form("Thomas", "secret", "someone")))).status,
		401,
	);
	// A form that misses a field, or a name that cannot be shown
	assert.equal((await refusal(users.signIn({ name: "Thomas" }))).status, 400);
	assert.equal((await refusal(users.signIn(form("   ")))).status, 400);
	assert.equal((await refusal(users.signIn(form("<b>x</b>")))).status, 400);
	assert.equal((await refusal(users.signIn(form("A".repeat(13))))).status, 400);
	assert.equal((await users.signIn(form("Thomas"))).name, "Thomas");

	const open = sessions({ user: "hivemind" }).users;
	assert.equal((await open.signIn(form("Anna", "", ""))).name, "Anna");
});

test("the credentials come from DEMO_USER and DEMO_PASSWORD", () => {
	assert.deepEqual(UserSessions.credentialsFrom({}), { user: "hivemind" });
	assert.deepEqual(
		UserSessions.credentialsFrom({ DEMO_USER: "", DEMO_PASSWORD: "" }),
		{ user: "hivemind" },
	);
	assert.deepEqual(
		UserSessions.credentialsFrom({ DEMO_USER: "demo", DEMO_PASSWORD: "pw" }),
		{ user: "demo", password: "pw" },
	);
});

test("past maxUsers the sign-in is refused with 503", async () => {
	const { users } = sessions();
	for (const name of ["A", "B", "C"]) {
		await users.signIn(form(name));
	}
	assert.equal((await refusal(users.signIn(form("D")))).status, 503);
});

test("a rider that cannot be set up refuses the sign-in", async () => {
	const { heard } = sessions();
	const failing = new UserSessions(
		CONFIG,
		CREDENTIALS,
		{
			setUp: async () => {
				throw new Error("PDS down");
			},
			tearDown: async () => {},
			busy: () => false,
			onPresent: () => {},
			onEnded: () => {},
			onError: (error) => heard.push(String(error)),
		},
		() => 0,
	);
	const refused = await refusal(failing.signIn(form("Thomas")));
	assert.equal(refused.status, 503);
	assert.match(refused.message, /PDS down/);
	assert.deepEqual(heard, ["Error: PDS down"]);
	assert.equal(failing.all.length, 0);
});

test("an idle session ends, but not while a ride of its rider is under way", async () => {
	const { users, heard, busy, at } = sessions();
	const thomas = await users.signIn(form("Thomas"));
	const anna = await users.signIn(form("Anna"));
	at(10 * 60_000);
	users.touch(anna.id);
	busy.add("Thomas");

	at(16 * 60_000);
	users.sweep();
	assert.ok(users.has(thomas.id));
	assert.ok(users.has(anna.id));

	busy.delete("Thomas");
	users.sweep();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(users.has(thomas.id), false);
	assert.ok(users.has(anna.id));
	assert.deepEqual(heard.slice(-2), [
		"ended: No ride requested for 15 minutes: signed out",
		"took down Thomas",
	]);
});

test("when the runner stops, every session ends as a sign-out does, a rider still set up too", async () => {
	const heard: string[] = [];
	// Mia's rider is still being set up when the runner stops
	let miaReady: () => void = () => {};
	const users = new UserSessions(
		CONFIG,
		CREDENTIALS,
		{
			setUp: async (_id, name) => {
				if (name === "Mia") {
					await new Promise<void>((resolve) => {
						miaReady = resolve;
					});
				}
				return name;
			},
			tearDown: async ({ rider }) => {
				heard.push(`took down ${rider}`);
			},
			busy: () => true,
			onPresent: () => {},
			onEnded: (_id, reason) => heard.push(`ended: ${reason}`),
			onError: (error) => heard.push(`error ${String(error)}`),
		},
		() => 0,
	);
	await users.signIn(form("Thomas"));
	await users.signIn(form("Anna"));
	const mia = refusal(users.signIn(form("Mia")));

	const closed = users.close("The demo is restarting");
	miaReady();
	await closed;

	// Busy or not, each session ended, and Mia's rider was taken down before the close ended
	assert.deepEqual(heard.sort(), [
		"ended: The demo is restarting",
		"ended: The demo is restarting",
		"took down Anna",
		"took down Mia",
		"took down Thomas",
	]);
	assert.equal(users.all.length, 0);
	assert.equal((await mia).status, 503);
	// No one signs in any more
	const late = await refusal(users.signIn(form("Lena")));
	assert.equal(late.status, 503);
	assert.match(late.message, /restarting/);
});

test("people with a page open are present; a closed page counts a little longer", async () => {
	const { users, heard } = sessions();
	const thomas = await users.signIn(form("Thomas"));
	const anna = await users.signIn(form("Anna"));
	users.onPage(thomas.id, true);
	users.onPage(anna.id, true);
	users.onPage(anna.id, true);
	assert.equal(users.present, 2);

	// A reload: the page closes and opens again within pageGoneMs
	users.onPage(thomas.id, false);
	users.onPage(thomas.id, true);
	assert.equal(users.present, 2);

	// One of two pages closes: still present
	users.onPage(anna.id, false);
	assert.equal(users.present, 2);
	users.onPage(anna.id, false);
	assert.equal(users.present, 2);
	await new Promise((resolve) => setTimeout(resolve, 40));
	assert.equal(users.present, 1);

	// Signing out leaves at once
	await users.signOut(thomas.id);
	assert.equal(users.present, 0);
	assert.deepEqual(
		heard.filter((line) => line.startsWith("present")),
		["present 1", "present 2", "present 1", "present 0"],
	);
	users.stop();
});
