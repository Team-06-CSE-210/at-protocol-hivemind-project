import assert from "node:assert/strict";
import { before, test } from "node:test";
import {
	type DidKeyPlugin,
	P256Keypair,
	p256Plugin,
	Secp256k1Keypair,
	secp256k1Plugin,
	type VerifyOptions,
} from "@atproto/crypto";
import { decapsulate, encapsulate } from "@atproto/space";
import { p256 } from "@noble/curves/p256";
import { secp256k1 } from "@noble/curves/secp256k1";
import { installNativeCrypto } from "../../core/protocol/communication/native_crypto.js";

// native_crypto.ts gives the same results as @atproto/crypto's own functions, which it replaces in
// the process that installs it. The originals are kept before, to compare with.

const pluginFunctions = (plugin: DidKeyPlugin) => ({
	decompress: plugin.decompressPubkey,
	compress: plugin.compressPubkey,
	verify: plugin.verifySignature,
});
const original = {
	p256: pluginFunctions(p256Plugin),
	secp256k1: pluginFunctions(secp256k1Plugin),
	ecdh: P256Keypair.prototype.ecdh,
	p256Import: P256Keypair.import,
	secp256k1Import: Secp256k1Keypair.import,
};
// Both curves: the plugin, the noble curve to make keys with, a keypair class
const CURVES = [
	{
		name: "P-256",
		plugin: p256Plugin,
		noble: p256,
		original: original.p256,
		create: () => P256Keypair.create(),
	},
	{
		name: "secp256k1",
		plugin: secp256k1Plugin,
		noble: secp256k1,
		original: original.secp256k1,
		create: () => Secp256k1Keypair.create(),
	},
] as const;
// Random inputs per test
const ROUNDS = 50;

let installed = false;

before(() => {
	installed = installNativeCrypto({});
});

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const randomP256Key = () => p256.utils.randomPrivateKey();

// What a check gave: true, false, or the error it threw
const outcome = async (check: Promise<boolean>): Promise<string> => {
	try {
		return String(await check);
	} catch (error) {
		return `error: ${(error as Error).message}`;
	}
};

// The same signature with s replaced by order - s: valid, but high-S where the original was low-S
const highSOf = (sig: Uint8Array, order: bigint): Uint8Array => {
	const twin = new Uint8Array(sig);
	const s = BigInt(`0x${hex(sig.subarray(32))}`);
	twin.set(Buffer.from((order - s).toString(16).padStart(64, "0"), "hex"), 32);
	return twin;
};

test("installing replaces the functions, once, unless HIVEMIND_NATIVE_CRYPTO=0", () => {
	assert.equal(installed, true);
	assert.notEqual(p256Plugin.decompressPubkey, original.p256.decompress);
	assert.notEqual(secp256k1Plugin.verifySignature, original.secp256k1.verify);
	assert.notEqual(P256Keypair.prototype.ecdh, original.ecdh);
	assert.notEqual(Secp256k1Keypair.import, original.secp256k1Import);
	assert.equal(installNativeCrypto({}), false);
	assert.equal(installNativeCrypto({ HIVEMIND_NATIVE_CRYPTO: "0" }), false);
});

for (const curve of CURVES) {
	test(`${curve.name}: points convert between their compressed and uncompressed forms as before`, () => {
		const randomKey = () => curve.noble.utils.randomPrivateKey();
		for (let round = 0; round < ROUNDS; round++) {
			const compressed = curve.noble.getPublicKey(randomKey(), true);
			const uncompressed = curve.noble.getPublicKey(randomKey(), false);
			assert.equal(
				hex(curve.plugin.decompressPubkey(compressed)),
				hex(curve.original.decompress(compressed)),
			);
			assert.equal(
				hex(curve.plugin.compressPubkey(uncompressed)),
				hex(curve.original.compress(uncompressed)),
			);
			assert.equal(
				hex(curve.plugin.compressPubkey(compressed)),
				hex(curve.original.compress(compressed)),
			);
		}
		// A point with an x past the field, and one in the hybrid form, are refused as before
		const offCurve = new Uint8Array(33).fill(0xff);
		offCurve[0] = 2;
		assert.throws(() => curve.original.decompress(offCurve));
		assert.throws(() => curve.plugin.decompressPubkey(offCurve));
		const hybrid = curve.noble.getPublicKey(randomKey(), false);
		hybrid[0] = 6 + (hybrid[64] & 1);
		assert.throws(() => curve.original.compress(hybrid));
		assert.throws(() => curve.plugin.compressPubkey(hybrid));
	});

	test(`${curve.name}: signature checks accept and refuse what the original does`, async () => {
		const keypair = await curve.create();
		const did = keypair.did();
		const strict: VerifyOptions = {};
		const malleable: VerifyOptions = { allowMalleableSig: true };
		const compactMalleable: VerifyOptions = {
			format: "compact",
			allowMalleableSig: true,
		};
		for (let round = 0; round < ROUNDS; round++) {
			const data = new TextEncoder().encode(`message ${round}`);
			const sig = await keypair.sign(data);
			// Valid; then other data; then the same signature with a high s, which only malleable
			// checks accept; then a DER signature, which only checks with an open format read
			const highS = highSOf(sig, curve.noble.CURVE.n);
			const der = curve.noble.Signature.fromCompact(sig).toDERRawBytes();
			const other = new TextEncoder().encode(`other ${round}`);
			for (const opts of [strict, malleable, compactMalleable]) {
				for (const [message, signature] of [
					[data, sig],
					[other, sig],
					[data, highS],
					[data, der],
				] as const) {
					assert.equal(
						await outcome(
							curve.plugin.verifySignature(did, message, signature, opts),
						),
						await outcome(curve.original.verify(did, message, signature, opts)),
						`${JSON.stringify(opts)}, ${signature.length} bytes`,
					);
				}
			}
			assert.equal(
				await curve.plugin.verifySignature(did, data, highS, malleable),
				true,
			);
		}
		// A signature with r or s out of range: refused, or an error, as the original
		const data = new Uint8Array(1);
		const zeros = new Uint8Array(64);
		const ones = new Uint8Array(64).fill(0xff);
		for (const signature of [zeros, ones]) {
			for (const opts of [strict, malleable, compactMalleable]) {
				assert.equal(
					await outcome(
						curve.plugin.verifySignature(did, data, signature, opts),
					),
					await outcome(curve.original.verify(did, data, signature, opts)),
				);
			}
		}
	});
}

test("the key exchange gives the same secret, for compressed and uncompressed keys", async () => {
	for (let round = 0; round < ROUNDS; round++) {
		const keypair = await original.p256Import.call(
			P256Keypair,
			randomP256Key(),
		);
		const other = p256.getPublicKey(randomP256Key(), round % 2 === 0);
		assert.equal(
			hex(keypair.ecdh(other)),
			hex(original.ecdh.call(keypair, other)),
		);
	}
});

test("new and imported keypairs are those the original makes, on both curves", async () => {
	for (let round = 0; round < ROUNDS; round++) {
		const p256Key = randomP256Key();
		const secp256k1Key = secp256k1.utils.randomPrivateKey();
		const pairs = [
			[
				await P256Keypair.import(p256Key, { exportable: true }),
				await original.p256Import.call(P256Keypair, p256Key, {
					exportable: true,
				}),
				await P256Keypair.import(hex(p256Key)),
			],
			[
				await Secp256k1Keypair.import(secp256k1Key, { exportable: true }),
				await original.secp256k1Import.call(Secp256k1Keypair, secp256k1Key, {
					exportable: true,
				}),
				await Secp256k1Keypair.import(hex(secp256k1Key)),
			],
		] as const;
		for (const [mine, theirs, fromHex] of pairs) {
			assert.equal(Object.getPrototypeOf(mine), Object.getPrototypeOf(theirs));
			assert.deepEqual({ ...mine }, { ...theirs });
			assert.equal(mine.did(), theirs.did());
			assert.equal(fromHex.did(), theirs.did());
		}
	}
	const created = await P256Keypair.create({ exportable: true });
	const again = await original.p256Import.call(
		P256Keypair,
		await created.export(),
	);
	assert.equal(created.did(), again.did());
	// An imported key's public key is kept for the next import, as a copy
	const kept = await Secp256k1Keypair.import(
		secp256k1.utils.randomPrivateKey(),
	);
	const exported = Buffer.from(kept.publicKeyBytes()).toString("hex");
	kept.publicKeyBytes().fill(0);
	const privateKey = (kept as unknown as { privateKey: Uint8Array }).privateKey;
	assert.equal(
		hex((await Secp256k1Keypair.import(privateKey)).publicKeyBytes()),
		exported,
	);
	// A key the curve refuses is refused as before
	const zero = new Uint8Array(32);
	await assert.rejects(Secp256k1Keypair.import(zero));
	await assert.rejects(original.secp256k1Import.call(Secp256k1Keypair, zero));
});

test("a secp256k1 signature from the account key checks against its did:key", async () => {
	const keypair = await Secp256k1Keypair.create({ exportable: true });
	const imported = await Secp256k1Keypair.import(await keypair.export());
	const data = new TextEncoder().encode("token");
	const sig = await imported.sign(data);
	assert.equal(
		await secp256k1Plugin.verifySignature(keypair.did(), data, sig),
		true,
	);
});

test("the Spaces beta's key exchange still agrees on both sides", async () => {
	const author = await P256Keypair.create();
	for (let round = 0; round < ROUNDS; round++) {
		const { keyShare, sharedSecret } = await encapsulate(
			author.did() as `did:key:${string}`,
		);
		assert.equal(hex(decapsulate(author, keyShare)), hex(sharedSecret));
	}
});
