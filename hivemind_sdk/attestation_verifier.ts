import { getVerificationMaterial } from "@atproto/common-web";
import { P256_JWT_ALG, parseDidKey, verifySignature } from "@atproto/crypto";
import { type DidDocument, getDidKeyFromMultibase } from "@atproto/identity";
import { encode } from "@atproto/lex-cbor";
import type { AttestationVerifier } from "../core/protocol/interfaces/internal/attestation.js";
import type {
	Assignment,
	Did,
	TaskId,
} from "../core/protocol/interfaces/internal/types.js";

// DidAttestationVerifier: the SDK's AttestationVerifier
// (core/protocol/interfaces/internal/attestation.ts). An agent acts on an assignment only if this
// returns true.
// Used by: hivemind_sdk/hivemind_agent.ts once an agent reads its assignment (K5), and the tests
//
// The rule is com.hivemind-network.defs#attestation: ES256 (P-256, compact, low-S) over SHA-256 of
// the DAG-CBOR encoding of the assignment without its attestation field. The coordinator signs
// with core/coordinator/authentication/attestation_signer.ts (attestedBytes). The SDK may not
// import core/coordinator/, so the encoding is repeated here; the tests check that both match.
// -> pass the record exactly as read from the task space, before any parsing that could change it
// -> only <trusted coordinator>#hivemind_attestation counts: the PDS holds the private key of
//    #atproto
// -> whether the assignment names this agent and this task is the caller's check
//
// Real network (@atproto/identity). IdResolver caches only with a didCache; without one, every
// assignment fetches the coordinator's DID document again:
//   const resolver = new IdResolver({ plcUrl, didCache: new MemoryCache() });
//   resolveDidDocument: (did, forceRefresh) => resolver.did.resolve(did, forceRefresh)

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Fragment of the attestation key in the coordinator's DID document (ADR-006)
const ATTESTATION_KEY_FRAGMENT = "hivemind_attestation";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Dependencies
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

/** Why an assignment was refused. */
export type AttestationRejectionReason =
	// No attestation with a key ID and signature bytes, or a record DAG-CBOR cannot encode
	| "malformedAssignment"
	// keyId is not <did>#<fragment>
	| "malformedKeyId"
	// The key's DID is not one of the trusted coordinators
	| "untrustedCoordinator"
	// The key is not the coordinator's #hivemind_attestation
	| "unexpectedKey"
	// No DID document, or one for another DID
	| "unresolvedDocument"
	// The document lists no #hivemind_attestation key
	| "missingKey"
	// The published key is not a P-256 key
	| "unsupportedKey"
	// The signature does not match the published key and the record
	| "badSignature";

export interface AttestationRejection {
	/** The assignment's task, if it names one. */
	taskId: TaskId | undefined;
	/** The key the attestation names, if it names one. */
	keyId: string | undefined;
	reason: AttestationRejectionReason;
}

export interface DidAttestationVerifierDependencies {
	// Look up a DID document; forceRefresh bypasses any cache (a key published or rotated since)
	resolveDidDocument(
		did: Did,
		forceRefresh: boolean,
	): Promise<DidDocument | null>;
	// Told why an assignment was refused, e.g. to log it; an error it throws reaches the caller
	onRejected?(rejection: AttestationRejection): void;
}

// The parts of an assignment the check needs
interface SignedParts {
	keyId: string;
	signature: Uint8Array;
	bytes: Uint8Array;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Attestation Verifier
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export class DidAttestationVerifier implements AttestationVerifier {
	constructor(
		private readonly dependencies: DidAttestationVerifierDependencies,
	) {}

	// True if the attestation verifies against #hivemind_attestation of a trusted coordinator
	// -> false for anything else, never an error of its own; onRejected says why
	// -> an untrusted or unexpected key is refused before any DID document is looked up
	// -> a failed first check is repeated once with a fresh, uncached DID document
	async verify(
		assignment: Assignment,
		trustedCoordinators: Did[],
	): Promise<boolean> {
		// 1. The attestation and the signed bytes: the record as read, without its attestation
		const signed = signedPartsOf(assignment);
		if (signed === undefined) {
			return this.reject(assignment, undefined, "malformedAssignment");
		}
		const { keyId, signature, bytes } = signed;

		// 2. The key must be a trusted coordinator's attestation key; no lookup has happened yet
		const key = splitKeyId(keyId);
		if (key === undefined) {
			return this.reject(assignment, keyId, "malformedKeyId");
		}
		if (!trustedCoordinators.includes(key.did)) {
			return this.reject(assignment, keyId, "untrustedCoordinator");
		}
		if (key.fragment !== ATTESTATION_KEY_FRAGMENT) {
			return this.reject(assignment, keyId, "unexpectedKey");
		}

		// 3. The published key and the signature; the second attempt skips caches, in case the key
		//    was published or rotated after the first document was cached
		let reason: AttestationRejectionReason = "unresolvedDocument";
		for (const forceRefresh of [false, true]) {
			const problem = await this.check(key.did, bytes, signature, forceRefresh);
			if (problem === undefined) {
				return true;
			}
			reason = problem;
		}
		return this.reject(assignment, keyId, reason);
	}

	// * * * * * * * * * * * * * * * * * *
	// Checks
	// * * * * * * * * * * * * * * * * * *

	// Check the signature against the key the coordinator's DID document publishes
	private async check(
		coordinator: Did,
		bytes: Uint8Array,
		signature: Uint8Array,
		forceRefresh: boolean,
	): Promise<AttestationRejectionReason | undefined> {
		const document = await this.resolve(coordinator, forceRefresh);
		if (document === undefined || document.id !== coordinator) {
			return "unresolvedDocument";
		}
		const didKey = attestationDidKeyOf(document);
		if (didKey === undefined) {
			return "missingKey";
		}
		if (!isP256DidKey(didKey)) {
			return "unsupportedKey";
		}
		return (await signatureMatches(didKey, bytes, signature))
			? undefined
			: "badSignature";
	}

	// Look a DID document up; a failed lookup counts as no document
	private async resolve(
		did: Did,
		forceRefresh: boolean,
	): Promise<DidDocument | undefined> {
		try {
			return (
				(await this.dependencies.resolveDidDocument(did, forceRefresh)) ??
				undefined
			);
		} catch {
			return undefined;
		}
	}

	// Report a refusal and return false
	private reject(
		assignment: Assignment,
		keyId: string | undefined,
		reason: AttestationRejectionReason,
	): false {
		// A malformed record can carry anything as its taskId; only a string is passed on
		const candidate = (assignment as Partial<Assignment> | null)?.taskId;
		const taskId = typeof candidate === "string" ? candidate : undefined;
		this.dependencies.onRejected?.({ taskId, keyId, reason });
		return false;
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The key ID, the signature and the signed bytes; undefined for a record that lacks them
// -> the bytes are encoded exactly like attestedBytes: the record without its attestation field
function signedPartsOf(assignment: Assignment): SignedParts | undefined {
	if (typeof assignment !== "object" || assignment === null) {
		return undefined;
	}
	const { attestation, ...unsigned } = assignment as Partial<Assignment>;
	const keyId: unknown = attestation?.keyId;
	const signature: unknown = attestation?.signature;
	if (typeof keyId !== "string" || !(signature instanceof Uint8Array)) {
		return undefined;
	}
	try {
		const bytes = encode(unsigned as Parameters<typeof encode>[0]);
		return { keyId, signature, bytes };
	} catch {
		return undefined;
	}
}

// <did>#<fragment> → its two parts; a DID never contains "#"
function splitKeyId(keyId: string): { did: Did; fragment: string } | undefined {
	const hash = keyId.indexOf("#");
	if (hash <= 0 || hash === keyId.length - 1 || !keyId.startsWith("did:")) {
		return undefined;
	}
	return {
		did: keyId.slice(0, hash) as Did,
		fragment: keyId.slice(hash + 1),
	};
}

// The document's #hivemind_attestation key as did:key, in either encoding: Multikey (did:web,
// plc.directory) or EcdsaSecp256r1VerificationKey2019 (dev-env's PLC directory, ADR-006).
// getVerificationMaterial finds "#<fragment>" and "<document id>#<fragment>", as atproto does
// for #atproto.
function attestationDidKeyOf(document: DidDocument): string | undefined {
	const material = getVerificationMaterial(document, ATTESTATION_KEY_FRAGMENT);
	if (material === undefined) {
		return undefined;
	}
	try {
		return getDidKeyFromMultibase(material);
	} catch {
		return undefined;
	}
}

// Whether a did:key is a P-256 key, the only one the attestation rule allows (ES256)
function isP256DidKey(didKey: string): boolean {
	try {
		return parseDidKey(didKey).jwtAlg === P256_JWT_ALG;
	} catch {
		return false;
	}
}

// Whether the signature matches: compact encoding and low-S only, so a signature cannot be
// re-encoded into a second valid one
async function signatureMatches(
	didKey: string,
	bytes: Uint8Array,
	signature: Uint8Array,
): Promise<boolean> {
	try {
		return await verifySignature(didKey, bytes, signature, {
			format: "compact",
		});
	} catch {
		return false;
	}
}
