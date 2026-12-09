import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import {
	type PlcDirectory,
	startPlcDirectory,
} from "../../core/hivemind_pds/plc_directory.js";

// The deployment's own PLC directory (ADR-025): identities registered here are kept in a SQLite
// file and served from here; what it does not know is asked of the upstream directory. Two
// directories on free ports, driven with the PLC client the PDS uses; no PDS.

// A new identity at a directory, as a PDS registers one for an account
async function register(
	url: string,
	handle: string,
): Promise<{ did: string; key: Secp256k1Keypair }> {
	const key = await Secp256k1Keypair.create();
	const did = await new plc.Client(url).createDid({
		signingKey: key.did(),
		handle,
		pds: "https://pds.example.test",
		rotationKeys: [key.did()],
		signer: key,
	});
	return { did, key };
}

// A file for a directory's database in a folder of its own
function databaseFile(): string {
	return path.join(mkdtempSync(path.join(tmpdir(), "plc-")), "plc.sqlite");
}

// Run with directories that are closed afterwards, whatever happens
async function withDirectories(
	run: (
		start: (
			options: Parameters<typeof startPlcDirectory>[0],
		) => Promise<PlcDirectory>,
	) => Promise<void>,
): Promise<void> {
	const started: PlcDirectory[] = [];
	try {
		await run(async (options) => {
			const directory = await startPlcDirectory(options);
			started.push(directory);
			return directory;
		});
	} finally {
		await Promise.all(started.map((directory) => directory.close()));
	}
}

test("an identity registered here is served from here, with its updates", async () => {
	await withDirectories(async (start) => {
		const directory = await start({ databasePath: ":memory:" });
		const client = new plc.Client(directory.url);
		const { did, key } = await register(directory.url, "one.test");

		assert.match(did, /^did:plc:/);
		assert.deepEqual((await client.getDocumentData(did)).alsoKnownAs, [
			"at://one.test",
		]);
		await client.updateHandle(did, key, "renamed.test");
		assert.deepEqual((await client.getDocumentData(did)).alsoKnownAs, [
			"at://renamed.test",
		]);
		assert.equal((await client.getOperationLog(did)).length, 2);
		assert.equal(directory.count(), 1);
	});
});

test("an operation that is not a valid next one is refused and changes nothing", async () => {
	await withDirectories(async (start) => {
		const directory = await start({ databasePath: ":memory:" });
		const client = new plc.Client(directory.url);
		const { did } = await register(directory.url, "one.test");
		// Signed with a key the identity does not name
		const stranger = await Secp256k1Keypair.create();

		await assert.rejects(client.updateHandle(did, stranger, "stolen.test"));
		assert.deepEqual((await client.getDocumentData(did)).alsoKnownAs, [
			"at://one.test",
		]);
		await assert.rejects(client.getDocumentData("did:plc:nosuchidentity"), {
			status: 404,
		});
	});
});

test("the identities are still there after a restart", async () => {
	await withDirectories(async (start) => {
		const databasePath = databaseFile();
		const first = await start({ databasePath });
		const { did, key } = await register(first.url, "kept.test");
		await first.close();

		const second = await start({ databasePath });
		const client = new plc.Client(second.url);
		assert.equal(second.count(), 1);
		assert.deepEqual((await client.getDocumentData(did)).alsoKnownAs, [
			"at://kept.test",
		]);
		// The log is intact: the next operation still follows the last one
		await client.updateHandle(did, key, "kept-again.test");
		assert.equal((await client.getOperationLog(did)).length, 2);
	});
});

test("an identity only the upstream directory knows is read and updated there", async () => {
	await withDirectories(async (start) => {
		const upstream = await start({ databasePath: ":memory:" });
		const directory = await start({
			databasePath: ":memory:",
			upstreamUrl: upstream.url,
		});
		const older = await register(upstream.url, "older.test");
		const through = new plc.Client(directory.url);

		// Read through this directory, though it holds nothing of it
		assert.deepEqual((await through.getDocumentData(older.did)).alsoKnownAs, [
			"at://older.test",
		]);
		assert.equal(directory.count(), 0);
		// An update goes to where the identity lives
		await through.updateHandle(older.did, older.key, "older-renamed.test");
		assert.equal(
			(await new plc.Client(upstream.url).getOperationLog(older.did)).length,
			2,
		);
		assert.equal(directory.count(), 0);
	});
});

test("a new identity is registered here only: the upstream directory never hears of it", async () => {
	await withDirectories(async (start) => {
		const upstream = await start({ databasePath: ":memory:" });
		const directory = await start({
			databasePath: ":memory:",
			upstreamUrl: upstream.url,
		});
		const synthetic = await register(directory.url, "synthetic.test");

		assert.equal(directory.count(), 1);
		assert.equal(upstream.count(), 0);
		await assert.rejects(
			new plc.Client(upstream.url).getDocumentData(synthetic.did),
			{ status: 404 },
		);
		// Its own updates stay here too
		await new plc.Client(directory.url).updateHandle(
			synthetic.did,
			synthetic.key,
			"synthetic-renamed.test",
		);
		assert.equal(upstream.count(), 0);
	});
});

test("an identity no directory knows is not found, and an upstream that is down is a gateway error", async () => {
	await withDirectories(async (start) => {
		const upstream = await start({ databasePath: ":memory:" });
		const directory = await start({
			databasePath: ":memory:",
			upstreamUrl: upstream.url,
		});
		const client = new plc.Client(directory.url);
		await assert.rejects(client.getDocumentData("did:plc:nosuchidentity"), {
			status: 404,
		});

		const { did } = await register(directory.url, "here.test");
		await upstream.close();
		await assert.rejects(client.getDocumentData("did:plc:nosuchidentity"), {
			status: 502,
		});
		// What is registered here does not need the upstream directory
		assert.deepEqual((await client.getDocumentData(did)).alsoKnownAs, [
			"at://here.test",
		]);
	});
});

test("many identities registered at once all arrive, each with its own log", async () => {
	await withDirectories(async (start) => {
		const directory = await start({ databasePath: databaseFile() });
		const made = await Promise.all(
			Array.from({ length: 40 }, (_, index) =>
				register(directory.url, `taxi-${index}.test`),
			),
		);

		assert.equal(directory.count(), 40);
		assert.equal(new Set(made.map(({ did }) => did)).size, 40);
		const exported = await new plc.Client(directory.url).export(undefined, 100);
		assert.equal(exported.length, 40);
	});
});
