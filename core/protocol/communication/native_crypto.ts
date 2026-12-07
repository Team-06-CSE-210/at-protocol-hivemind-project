import {
	createECDH,
	createHash,
	createPublicKey,
	ECDH,
	type KeyObject,
	verify,
} from "node:crypto";
import {
	extractMultikey,
	extractPrefixedBytes,
	hasPrefix,
	P256_DID_PREFIX,
	P256Keypair,
	p256Plugin,
	SECP256K1_DID_PREFIX,
	Secp256k1Keypair,
	secp256k1Plugin,
	type VerifyOptions,
} from "@atproto/crypto";

// Node's built-in crypto (OpenSSL) for the elliptic-curve work a PDS does on every space request
// (ADR-015): the P-256 key exchange that keys each MAC (@atproto/space kem.js), deriving a
// keypair's public key (P-256 for the exchange, secp256k1 for the account key the PDS loads to
// sign a token), converting did:key points, and checking signatures on both curves (credentials,
// signed requests, space tokens, service auth). @atproto/crypto does them in JavaScript
// (@noble/curves), about 20 times slower; in the load test they were 41% of the PDS's CPU
// (docs/Load_Test.md).
//
// Each process's entry point calls installNativeCrypto (the coordinator, the demo runner, the load
// driver, the local and the deployed PDS); it replaces those functions of @atproto/crypto in that
// process with versions that give the same results (tests/gateway/native_crypto.test.ts). Each
// falls back to the original on anything unexpected, so an input the original refuses is refused
// with the original's error. Signing stays as it is: @noble/curves signs deterministically
// (RFC 6979), OpenSSL does not. HIVEMIND_NATIVE_CRYPTO=0 turns it off. Modules that only import
// this one change nothing.
// Written with erasable types only: the deployed PDS loads this file as TypeScript
// (deploy/pds_server.mjs).

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export const NATIVE_CRYPTO_VARIABLE = "HIVEMIND_NATIVE_CRYPTO";

type Bytes = Uint8Array;

// What the native side needs to know of a curve
type Curve = {
	// OpenSSL's name for it
	readonly name: string;
	// The multicodec prefix of its did:key
	readonly didPrefix: Bytes;
	// The DER prefix of a public key in SubjectPublicKeyInfo form, before its uncompressed point
	readonly spkiPrefix: Buffer;
	// The order of its group: a signature's r and s are from 1 to order - 1, and a strict one's s
	// at most half of it (low-S, as @atproto/crypto asks)
	readonly order: bigint;
};

const P256: Curve = {
	name: "prime256v1",
	didPrefix: P256_DID_PREFIX,
	// RFC 5480: id-ecPublicKey, secp256r1
	spkiPrefix: Buffer.from(
		"3059301306072a8648ce3d020106082a8648ce3d030107034200",
		"hex",
	),
	// SEC 2, section 2.4.2: n
	order: BigInt(
		"0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551",
	),
};

const SECP256K1: Curve = {
	name: "secp256k1",
	didPrefix: SECP256K1_DID_PREFIX,
	// RFC 5480: id-ecPublicKey, secp256k1 (SEC 2: 1.3.132.0.10)
	spkiPrefix: Buffer.from(
		"3056301006072a8648ce3d020106052b8104000a034200",
		"hex",
	),
	// SEC 2, section 2.4.1: n
	order: BigInt(
		"0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141",
	),
};

// The first byte of a DER signature (a SEQUENCE)
const DER_SEQUENCE = 0x30;
// Public keys kept as KeyObjects for signature checks, and those of imported private keys (under
// the private key's hash): the same few keys sign most requests, and a PDS imports the same
// account and KEM keys on every request
const MAX_CACHED_KEYS = 1_000;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Installing
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// What installing replaces of a did:key plugin (DidKeyPlugin of @atproto/crypto)
type Plugin = {
	verifySignature: (
		did: string,
		data: Bytes,
		sig: Bytes,
		opts?: VerifyOptions,
	) => Promise<boolean>;
	compressPubkey: (pubkey: Bytes) => Bytes;
	decompressPubkey: (compressed: Bytes) => Bytes;
};

// What installing replaces of a keypair class (P256Keypair, Secp256k1Keypair)
type KeypairStatics<K> = {
	readonly prototype: object;
	create(opts?: { exportable?: boolean }): Promise<K>;
	import(privKey: Bytes | string, opts?: { exportable?: boolean }): Promise<K>;
};

let installed = false;

// Replace the functions of @atproto/crypto named at the top in this process; false if turned off
// or already done. The keypairs' statics are replaced only if a keypair still has the fields they
// set
export function installNativeCrypto(
	environment: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	if (installed || environment[NATIVE_CRYPTO_VARIABLE] === "0") {
		return false;
	}
	installed = true;

	// 1. did:key points and signature checks, on both curves
	for (const [plugin, curve] of [
		[p256Plugin, P256],
		[secp256k1Plugin, SECP256K1],
	] as const) {
		replacePoints(plugin, curve);
		replaceVerify(plugin, curve);
	}

	// 2. Key exchange: the x coordinate of the shared point, as P256Keypair.ecdh returns it
	const keypairPrototype = P256Keypair.prototype as unknown as {
		ecdh(publicKey: Bytes): Bytes;
	};
	const { ecdh } = keypairPrototype;
	keypairPrototype.ecdh = function (this: { privateKey: Bytes }, publicKey) {
		return orElse(
			() => {
				const exchange = createECDH(P256.name);
				exchange.setPrivateKey(this.privateKey);
				return new Uint8Array(exchange.computeSecret(publicKey));
			},
			() => ecdh.call(this, publicKey),
		);
	};

	// 3. Keypairs with the public key derived natively: new and imported P-256 keypairs (one per
	//    key exchange), imported secp256k1 ones (the account key, on every token the PDS signs).
	//    Only if a keypair has exactly the fields set here, so a later @atproto/crypto with other
	//    fields keeps its own
	const p256Statics = P256Keypair as unknown as KeypairStatics<P256Keypair>;
	if (hasKnownFields(new P256Keypair(new Uint8Array(32).fill(1), false))) {
		const { create } = p256Statics;
		p256Statics.create = async (opts) => {
			const keypair = attempt(() => {
				const exchange = createECDH(P256.name);
				exchange.generateKeys();
				return keypairOf(
					P256,
					p256Statics,
					"ES256",
					padded(exchange.getPrivateKey()),
					opts?.exportable,
					false,
				);
			});
			return keypair ?? create.call(p256Statics, opts);
		};
		replaceImport(p256Statics, P256, "ES256");
	}
	if (hasKnownFields(new Secp256k1Keypair(new Uint8Array(32).fill(1), false))) {
		replaceImport(
			Secp256k1Keypair as unknown as KeypairStatics<Secp256k1Keypair>,
			SECP256K1,
			"ES256K",
		);
	}
	return true;
}

// did:key points: compressed (33 bytes) and uncompressed (65 bytes) forms
function replacePoints(plugin: Plugin, curve: Curve): void {
	const { compressPubkey, decompressPubkey } = plugin;
	plugin.decompressPubkey = (compressed) =>
		orElse(
			() =>
				isPoint(compressed, 33)
					? convert(curve, compressed, "uncompressed")
					: undefined,
			() => decompressPubkey(compressed),
		);
	plugin.compressPubkey = (pubkey) =>
		orElse(
			() =>
				isPoint(pubkey, 33) || isPoint(pubkey, 65)
					? convert(curve, pubkey, "compressed")
					: undefined,
			() => compressPubkey(pubkey),
		);
}

// Signature checks over SHA-256 of the data, as @atproto/crypto's verifySig does them: a
// 64-byte signature (r || s) with r and s in range; strict checks (the default) refuse a high s,
// malleable ones (allowMalleableSig, as service auth and signed requests use) accept it. A
// signature that may be DER or is out of range, or anything else, goes to the original, which
// refuses it or throws as it did
function replaceVerify(plugin: Plugin, curve: Curve): void {
	const { verifySignature } = plugin;
	plugin.verifySignature = (did, data, sig, opts) => {
		const malleable = opts?.allowMalleableSig ?? false;
		const format = opts?.format ?? (malleable ? undefined : "compact");
		const compact =
			sig.length === 64 &&
			(format === "compact" ||
				(format === undefined && sig[0] !== DER_SEQUENCE));
		if (!compact) {
			return verifySignature(did, data, sig, opts);
		}
		try {
			const r = bigIntOf(sig.subarray(0, 32));
			const s = bigIntOf(sig.subarray(32));
			if (!inRange(r, curve) || !inRange(s, curve)) {
				return verifySignature(did, data, sig, opts);
			}
			if (!malleable && s > curve.order >> 1n) {
				return Promise.resolve(false);
			}
			const key = publicKeyObject(curve, keyOfDid(curve, did));
			return Promise.resolve(
				verify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, sig),
			);
		} catch {
			return verifySignature(did, data, sig, opts);
		}
	};
}

// Imported keypairs: a 32-byte private key, or 64 lowercase hex digits
function replaceImport<K>(
	statics: KeypairStatics<K>,
	curve: Curve,
	jwtAlg: string,
): void {
	const { import: importKey } = statics;
	statics.import = async (privKey, opts) => {
		const keypair = attempt(() => {
			const bytes =
				typeof privKey !== "string"
					? privKey
					: /^[0-9a-f]{64}$/.test(privKey)
						? new Uint8Array(Buffer.from(privKey, "hex"))
						: undefined;
			return bytes === undefined
				? undefined
				: keypairOf(curve, statics, jwtAlg, bytes, opts?.exportable, true);
		});
		return keypair ?? importKey.call(statics, privKey, opts);
	};
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The native result, or the original's for anything the native side throws or leaves undefined
function orElse<T>(native: () => T | undefined, original: () => T): T {
	return attempt(native) ?? original();
}

function attempt<T>(native: () => T | undefined): T | undefined {
	try {
		return native();
	} catch {
		return undefined;
	}
}

// Whether the bytes are a point in the form @noble/curves reads: 02 or 03 and x (33 bytes), or 04,
// x and y (65 bytes). OpenSSL would also read the hybrid form (06, 07), which @noble/curves refuses
function isPoint(bytes: Bytes, length: 33 | 65): boolean {
	return (
		bytes.length === length &&
		(length === 33 ? bytes[0] === 2 || bytes[0] === 3 : bytes[0] === 4)
	);
}

function convert(
	curve: Curve,
	point: Bytes,
	format: "compressed" | "uncompressed",
): Bytes {
	return new Uint8Array(
		ECDH.convertKey(point, curve.name, undefined, undefined, format) as Buffer,
	);
}

// Whether a keypair has exactly the fields keypairOf sets
function hasKnownFields(keypair: object): boolean {
	return (
		Object.keys(keypair).sort().join() ===
		["exportable", "jwtAlg", "privateKey", "publicKey"].join()
	);
}

// A keypair as the constructor builds it, with the compressed public key derived natively; an
// imported key's public key is kept (cached) for the next import of the same key
function keypairOf<K>(
	curve: Curve,
	statics: KeypairStatics<K>,
	jwtAlg: string,
	privateKey: Bytes,
	exportable: boolean | undefined,
	cached: boolean,
): K | undefined {
	if (privateKey.length !== 32) {
		return undefined;
	}
	const keypair = Object.create(statics.prototype) as Record<string, unknown>;
	keypair.privateKey = privateKey;
	keypair.exportable = exportable ?? false;
	keypair.jwtAlg = jwtAlg;
	keypair.publicKey = publicKeyOf(curve, privateKey, cached);
	return keypair as K;
}

// The kept public keys, under the curve and the SHA-256 of the private key, so the private keys
// themselves are not kept
const publicKeys = new Map<string, Bytes>();

// The compressed public key of a private key; throws for a key the curve refuses
function publicKeyOf(curve: Curve, privateKey: Bytes, cached: boolean): Bytes {
	const id = cached
		? `${curve.name}:${createHash("sha256").update(privateKey).digest("hex")}`
		: undefined;
	let publicKey = id === undefined ? undefined : publicKeys.get(id);
	if (publicKey === undefined) {
		const exchange = createECDH(curve.name);
		exchange.setPrivateKey(privateKey);
		publicKey = new Uint8Array(
			exchange.getPublicKey(null, "compressed") as Buffer,
		);
		if (id !== undefined) {
			if (publicKeys.size >= MAX_CACHED_KEYS) {
				publicKeys.clear();
			}
			publicKeys.set(id, publicKey);
		}
	}
	// A copy, so a caller that changes its keypair's bytes leaves the kept key as it was
	return publicKey.slice();
}

// OpenSSL drops leading zero bytes of a private key; the keypairs keep all 32
function padded(key: Buffer): Bytes {
	const bytes = new Uint8Array(32);
	bytes.set(key, 32 - key.length);
	return bytes;
}

// The compressed point of a did:key on the curve
function keyOfDid(curve: Curve, did: string): Bytes {
	const prefixed = extractPrefixedBytes(extractMultikey(did));
	if (!hasPrefix(prefixed, curve.didPrefix)) {
		throw new Error(`Not a ${curve.name} did:key: ${did}`);
	}
	return prefixed.slice(curve.didPrefix.length);
}

const keyObjects = new Map<string, KeyObject>();

function publicKeyObject(curve: Curve, compressed: Bytes): KeyObject {
	const id = `${curve.name}:${Buffer.from(compressed).toString("hex")}`;
	let key = keyObjects.get(id);
	if (key === undefined) {
		if (!isPoint(compressed, 33)) {
			throw new Error("Expected a compressed point");
		}
		key = createPublicKey({
			key: Buffer.concat([
				curve.spkiPrefix,
				convert(curve, compressed, "uncompressed"),
			]),
			format: "der",
			type: "spki",
		});
		if (keyObjects.size >= MAX_CACHED_KEYS) {
			keyObjects.clear();
		}
		keyObjects.set(id, key);
	}
	return key;
}

// Whether a signature's r or s is from 1 to the order - 1
function inRange(value: bigint, curve: Curve): boolean {
	return value > 0n && value < curve.order;
}

function bigIntOf(bytes: Bytes): bigint {
	return BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
}

// What an entry point logs once it installed: whether, and how to turn it off
export const NATIVE_CRYPTO_NOTE = `P-256 and secp256k1 key work and signature checks through node:crypto (${NATIVE_CRYPTO_VARIABLE}=0 turns it off)`;
