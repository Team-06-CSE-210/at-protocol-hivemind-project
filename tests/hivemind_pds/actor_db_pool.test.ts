import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { AtpAgent } from "@atproto/api";
import { TestNetworkNoAppView } from "@atproto/dev-env";
import {
	type ActorDbPool,
	installActorDbPool,
} from "../../core/hivemind_pds/actor_db_pool.js";

// The PDS keeps account databases open between requests (actor_db_pool.ts): on a real PDS and PLC
// directory (@atproto/dev-env), writes and reads give the same answers, a request finds its
// account's connection open with its statements prepared, concurrent requests each get one, an
// error that is not the database's keeps it, and deleting an account closes its connections.
// About ten seconds.

const COLLECTION = "com.example.note";

let network: TestNetworkNoAppView;
let pool: ActorDbPool;

before(async () => {
	network = await TestNetworkNoAppView.create({});
	const installed = installActorDbPool(network.pds.ctx.actorStore, {});
	assert.ok(installed !== undefined);
	pool = installed;
});

after(async () => {
	await pool?.closeAll();
	await network?.close();
});

async function account(name: string): Promise<AtpAgent> {
	const agent = new AtpAgent({ service: network.pds.url });
	await agent.createAccount({
		handle: `${name}.test`,
		email: `${name}@test.invalid`,
		password: "password",
	});
	return agent;
}

function note(agent: AtpAgent, text: string) {
	return agent.com.atproto.repo.createRecord({
		repo: agent.assertDid,
		collection: COLLECTION,
		record: { $type: COLLECTION, text },
		validate: false,
	});
}

async function texts(agent: AtpAgent): Promise<string[]> {
	const { data } = await agent.com.atproto.repo.listRecords({
		repo: agent.assertDid,
		collection: COLLECTION,
		limit: 100,
	});
	return data.records.map(({ value }) => (value as { text: string }).text);
}

test("installing once, unless HIVEMIND_DB_POOL=0", () => {
	assert.equal(installActorDbPool(network.pds.ctx.actorStore, {}), undefined);
	const other = { cfg: {} };
	assert.equal(installActorDbPool(other, { HIVEMIND_DB_POOL: "0" }), undefined);
	assert.equal(
		installActorDbPool({ cfg: { disableWalAutoCheckpoint: true } }, {}),
		undefined,
	);
});

test("an account's requests find its database open, and see each other's writes", async () => {
	const alice = await account("alice");
	const before = pool.stats();

	for (let index = 0; index < 5; index++) {
		await note(alice, `note ${index}`);
		assert.equal((await texts(alice)).length, index + 1);
	}

	const { opened, reused, statementsReused } = pool.stats();
	assert.ok(opened - before.opened <= 2, `${opened - before.opened} opened`);
	assert.ok(reused - before.reused >= 8, `${reused - before.reused} reused`);
	// The same queries again: their statements stay prepared
	assert.ok(statementsReused - before.statementsReused >= 10);
});

test("concurrent requests each get a connection, and every write is kept", async () => {
	const bob = await account("bob");

	await Promise.all(
		Array.from({ length: 20 }, (_, index) =>
			index % 2 === 0 ? note(bob, `note ${index}`) : texts(bob),
		),
	);

	assert.deepEqual(
		(await texts(bob)).sort(),
		Array.from({ length: 10 }, (_, index) => `note ${index * 2}`).sort(),
	);
	// Some were handed out again; at most four per account stay open
	assert.ok(pool.stats().idle <= 4 * 3, `${pool.stats().idle} idle`);
});

test("a request refused for a reason of its own keeps the connection", async () => {
	const carol = await account("carol");
	await note(carol, "first");
	const before = pool.stats();

	await assert.rejects(
		carol.com.atproto.repo.getRecord({
			repo: carol.assertDid,
			collection: COLLECTION,
			rkey: "missing",
		}),
	);
	assert.deepEqual(await texts(carol), ["first"]);

	assert.equal(pool.stats().closed, before.closed);
});

test("deleting an account closes its idle connections", async () => {
	const dave = await account("dave");
	await note(dave, "first");
	await texts(dave);
	const before = pool.stats();
	assert.ok(before.idle > 0);

	await network.pds.ctx.actorStore.destroy(dave.assertDid);

	const after = pool.stats();
	assert.ok(after.closed > before.closed);
	assert.ok(after.idle < before.idle);
	await assert.rejects(texts(dave));
});

test("after closeAll no connection stays open, and requests still work", async () => {
	const erin = await account("erin");
	await pool.closeAll();
	assert.equal(pool.stats().idle, 0);

	await note(erin, "after");
	assert.deepEqual(await texts(erin), ["after"]);
	assert.equal(pool.stats().idle, 0);
});
