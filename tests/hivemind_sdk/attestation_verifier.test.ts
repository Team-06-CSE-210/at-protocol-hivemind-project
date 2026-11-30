import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	bytesToMultibase,
	P256Keypair,
	parseDidKey,
	Secp256k1Keypair,
	verifySignature,
} from "@atproto/crypto";
import type { DidDocument } from "@atproto/identity";
import {
	attestedBytes,
	P256AttestationSigner,
	type UnsignedAssignment,
} from "../../core/coordinator/authentication/attestation_signer.js";
import {
	attestationKeyId,
	buildDidDocument,
	coordinatorDid,
} from "../../core/coordinator/authentication/did_document.js";
import { DEFAULT_IDENTITY_CONFIG } from "../../core/coordinator/config/identity_config.js";
import {
	LocalSimGateway,
	LocalSimSpaceAuthority,
} from "../../core/protocol/communication/in_memory/at_gateway_localsim.js";
import { AtProtocolNetwork } from "../../core/protocol/communication/in_memory/at_protocol_network.js";
import type {
	Assignment,
	Did,
	TypedObject,
} from "../../core/protocol/interfaces/internal/types.js";
import { taskSpaceRef } from "../../core/protocol/protocol_config/space_definition.js";
import {
	type AttestationRejection,
	type AttestationRejectionReason,
	DidAttestationVerifier,
} from "../../hivemind_sdk/attestation_verifier.js";
import { AtprotoSpaces } from "../../services/space_service/atproto_spaces.js";
import {
	RIDER,
	rideOffer,
	rideRequest,
	TAXI_ONE,
	taskIdFor,
} from "../coordinator/fixtures.js";
import { eventually } from "../gateway/gateway_contract.js";
import { loadSpacePolicies } from "../services/space_service/space_policies.js";

// The SDK's verifier against the coordinator's own signer and DID document: what the signer
// signs must verify, and every change, untrusted coordinator or wrong key must be refused.

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Coordinator and assignment
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// did:web:hivemind-network.com and its #hivemind_attestation key, as the coordinator names them
const COORDINATOR = coordinatorDid(DEFAULT_IDENTITY_CONFIG);
const KEY_ID = attestationKeyId(COORDINATOR, DEFAULT_IDENTITY_CONFIG);
const STRANGER: Did = "did:web:other-coordinator.example";

// P-256 group order n (SEC 2, secp256r1): (r, s) and (r, n - s) are both valid signatures
const P256_ORDER =
	0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

const TASK_ID = taskIdFor("attested");
const UNSIGNED: UnsignedAssignment = {
	$type: "com.hivemind-network.coordinator.assignment",
	taskId: TASK_ID,
	agent: TAXI_ONE,
	requester: RIDER,
	request: rideRequest(TASK_ID).payload,
	terms: rideOffer(TASK_ID, 120).payload as TypedObject,
	issuedAt: "2026-11-25T21:40:05.000Z",
};

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tests
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

describe("DidAttestationVerifier: accepted assignments", () => {
	it("accepts an assignment signed by the coordinator's P256AttestationSigner", async () => {
		const coordinator = await newCoordinator();
		const harness = harnessFor(documentsOf(coordinator.document));
		const assignment = await sign(coordinator.signer);

		assert.equal(
			await harness.verifier.verify(assignment, [COORDINATOR]),
			true,
		);
		assert.deepEqual(harness.rejections, []);
		assert.deepEqual(harness.lookups, [
			{ did: COORDINATOR, forceRefresh: false },
		]);
	});

	it("accepts the key in dev-env's older EcdsaSecp256r1VerificationKey2019 encoding", async () => {
		const coordinator = await newCoordinator();
		const document = withAttestationKey(coordinator.document, {
			type: "EcdsaSecp256r1VerificationKey2019",
			publicKeyMultibase: bytesToMultibase(
				parseDidKey(coordinator.signer.publicDidKey()).keyBytes,
				"base58btc",
			),
		});
		const harness = harnessFor(documentsOf(document));

		assert.equal(
			await harness.verifier.verify(await sign(coordinator.signer), [
				COORDINATOR,
			]),
			true,
		);
	});

	it("accepts a key listed with a relative id", async () => {
		const coordinator = await newCoordinator();
		const document = withAttestationKey(coordinator.document, {
			id: "#hivemind_attestation",
		});
		const harness = harnessFor(documentsOf(document));

		assert.equal(
			await harness.verifier.verify(await sign(coordinator.signer), [
				COORDINATOR,
			]),
			true,
		);
	});

	it("looks the document up again, uncached, after the key was rotated", async () => {
		const before = await newCoordinator();
		const after = await newCoordinator();
		const harness = harnessFor((_did, forceRefresh) =>
			forceRefresh ? after.document : before.document,
		);

		assert.equal(
			await harness.verifier.verify(await sign(after.signer), [COORDINATOR]),
			true,
		);
		assert.deepEqual(harness.lookups, [
			{ did: COORDINATOR, forceRefresh: false },
			{ did: COORDINATOR, forceRefresh: true },
		]);
	});

	it("accepts the assignment as the agent reads it back from its task space", async () => {
		const coordinator = await newCoordinator();
		const network = new AtProtocolNetwork();
		const spaces = new AtprotoSpaces(
			{
				coordinator: COORDINATOR,
				gateway: new LocalSimGateway(network, COORDINATOR),
				authority: new LocalSimSpaceAuthority(network, COORDINATOR),
			},
			await loadSpacePolicies(COORDINATOR),
		);
		await spaces.createTaskSpace(TASK_ID, RIDER);
		await spaces.assign(TASK_ID, await sign(coordinator.signer));

		// The winning agent follows its task space and keeps the record exactly as it arrives
		const taxi = new LocalSimGateway(network, TAXI_ONE);
		const records: unknown[] = [];
		const stop = await taxi.watchSpace(
			taskSpaceRef(COORDINATOR, TASK_ID),
			(change) => {
				if (
					change.collection === "com.hivemind-network.coordinator.assignment"
				) {
					records.push(change.record);
				}
			},
		);
		await eventually(() => assert.equal(records.length, 1));
		stop();

		const harness = harnessFor(documentsOf(coordinator.document));
		assert.equal(
			await harness.verifier.verify(records[0] as Assignment, [COORDINATOR]),
			true,
		);
	});
});

describe("DidAttestationVerifier: refused assignments", () => {
	// Every signed field matters; a change is caught only by the signature
	const changes: Array<[string, Partial<UnsignedAssignment>]> = [
		[
			"the price in the terms",
			{
				terms: withField(UNSIGNED.terms, "price", {
					amountMinor: 1_500,
					currency: "USD",
				}),
			},
		],
		[
			"the dropoff in the request",
			{
				request: withField(UNSIGNED.request, "dropoff", {
					latE7: 327_000_000,
					lonE7: -1_171_000_000,
				}),
			},
		],
		["the task ID", { taskId: taskIdFor("another") }],
		["the agent", { agent: "did:plc:taxitwo" }],
		["the requester", { requester: "did:plc:stranger" }],
		["the issue time", { issuedAt: "2026-11-25T21:40:06.000Z" }],
	];
	for (const [field, change] of changes) {
		it(`refuses an assignment whose ${field} changed after signing`, async () => {
			const coordinator = await newCoordinator();
			const harness = harnessFor(documentsOf(coordinator.document));
			const tampered = { ...(await sign(coordinator.signer)), ...change };

			assert.equal(
				await harness.verifier.verify(tampered, [COORDINATOR]),
				false,
			);
			assert.deepEqual(reasons(harness), ["badSignature"]);
		});
	}

	it("refuses a coordinator the agent does not trust, without looking anything up", async () => {
		const coordinator = await newCoordinator();
		const harness = harnessFor(documentsOf(coordinator.document));

		assert.equal(
			await harness.verifier.verify(await sign(coordinator.signer), [STRANGER]),
			false,
		);
		assert.deepEqual(harness.rejections, [
			{ taskId: TASK_ID, keyId: KEY_ID, reason: "untrustedCoordinator" },
		]);
		assert.deepEqual(harness.lookups, []);
	});

	it("refuses an attestation that names #atproto, even one the PDS's key signed", async () => {
		const coordinator = await newCoordinator();
		const harness = harnessFor(documentsOf(coordinator.document));
		const assignment: Assignment = {
			...UNSIGNED,
			attestation: {
				keyId: `${COORDINATOR}#atproto`,
				signature: await coordinator.pdsKey.sign(attestedBytes(UNSIGNED)),
			},
		};

		assert.equal(
			await harness.verifier.verify(assignment, [COORDINATOR]),
			false,
		);
		assert.deepEqual(reasons(harness), ["unexpectedKey"]);
		assert.deepEqual(harness.lookups, []);
	});

	it("refuses an assignment signed with a key the document does not publish", async () => {
		const coordinator = await newCoordinator();
		const impostor = await newCoordinator();
		const harness = harnessFor(documentsOf(coordinator.document));

		assert.equal(
			await harness.verifier.verify(await sign(impostor.signer), [COORDINATOR]),
			false,
		);
		assert.deepEqual(reasons(harness), ["badSignature"]);
		assert.equal(harness.lookups.length, 2);
	});

	it("refuses a document that lists no #hivemind_attestation key", async () => {
		const coordinator = await newCoordinator();
		const document: DidDocument = {
			...coordinator.document,
			verificationMethod: coordinator.document.verificationMethod?.filter(
				({ id }) => !id.endsWith("#hivemind_attestation"),
			),
		};
		const harness = harnessFor(documentsOf(document));

		assert.equal(
			await harness.verifier.verify(await sign(coordinator.signer), [
				COORDINATOR,
			]),
			false,
		);
		assert.deepEqual(reasons(harness), ["missingKey"]);
	});

	it("refuses a document that belongs to another DID", async () => {
		const coordinator = await newCoordinator();
		const harness = harnessFor(() => ({
			...coordinator.document,
			id: STRANGER,
		}));

		assert.equal(
			await harness.verifier.verify(await sign(coordinator.signer), [
				COORDINATOR,
			]),
			false,
		);
		assert.deepEqual(reasons(harness), ["unresolvedDocument"]);
	});

	it("refuses a secp256k1 key published as #hivemind_attestation", async () => {
		const coordinator = await newCoordinator();
		const k256 = await Secp256k1Keypair.create();
		const document = withAttestationKey(coordinator.document, {
			publicKeyMultibase: k256.did().replace("did:key:", ""),
		});
		const harness = harnessFor(documentsOf(document));
		const assignment: Assignment = {
			...UNSIGNED,
			attestation: {
				keyId: KEY_ID,
				signature: await k256.sign(attestedBytes(UNSIGNED)),
			},
		};

		assert.equal(
			await harness.verifier.verify(assignment, [COORDINATOR]),
			false,
		);
		assert.deepEqual(reasons(harness), ["unsupportedKey"]);
	});

	it("refuses a high-S or DER copy of a valid signature", async () => {
		const coordinator = await newCoordinator();
		const assignment = await sign(coordinator.signer);
		const { signature } = assignment.attestation;

		// Both copies are genuine signatures of the same bytes, refused only for their form
		const publicKey = coordinator.signer.publicDidKey();
		const bytes = attestedBytes(UNSIGNED);
		assert.equal(
			await verifySignature(publicKey, bytes, highS(signature), {
				allowMalleableSig: true,
			}),
			true,
		);
		assert.equal(
			await verifySignature(publicKey, bytes, derEncoded(signature), {
				format: "der",
			}),
			true,
		);

		for (const copy of [highS(signature), derEncoded(signature)]) {
			const harness = harnessFor(documentsOf(coordinator.document));
			const altered = {
				...assignment,
				attestation: { keyId: KEY_ID, signature: copy },
			};
			assert.equal(
				await harness.verifier.verify(altered, [COORDINATOR]),
				false,
			);
			assert.deepEqual(reasons(harness), ["badSignature"]);
		}
	});

	it("refuses when the document cannot be looked up, after one uncached retry", async () => {
		const coordinator = await newCoordinator();
		const assignment = await sign(coordinator.signer);

		const missing = harnessFor(() => null);
		assert.equal(
			await missing.verifier.verify(assignment, [COORDINATOR]),
			false,
		);
		assert.deepEqual(reasons(missing), ["unresolvedDocument"]);
		assert.deepEqual(
			missing.lookups.map(({ forceRefresh }) => forceRefresh),
			[false, true],
		);

		const failing = harnessFor(() => {
			throw new Error("PLC directory unreachable");
		});
		assert.equal(
			await failing.verifier.verify(assignment, [COORDINATOR]),
			false,
		);
		assert.deepEqual(reasons(failing), ["unresolvedDocument"]);
	});

	it("refuses a record without an attestation, or with a signature that is not bytes", async () => {
		const coordinator = await newCoordinator();
		const harness = harnessFor(documentsOf(coordinator.document));
		const withoutAttestation = { ...UNSIGNED } as unknown as Assignment;
		const textSignature = {
			...UNSIGNED,
			attestation: { keyId: KEY_ID, signature: "c2lnbmF0dXJl" },
		} as unknown as Assignment;

		assert.equal(
			await harness.verifier.verify(withoutAttestation, [COORDINATOR]),
			false,
		);
		assert.equal(
			await harness.verifier.verify(textSignature, [COORDINATOR]),
			false,
		);
		assert.deepEqual(reasons(harness), [
			"malformedAssignment",
			"malformedAssignment",
		]);
		assert.deepEqual(harness.lookups, []);
	});

	it("reports no taskId for a record whose taskId is not a string", async () => {
		const harness = harnessFor(() => null);
		const numbered = { ...UNSIGNED, taskId: 42 } as unknown as Assignment;

		assert.equal(await harness.verifier.verify(numbered, [COORDINATOR]), false);
		assert.deepEqual(harness.rejections, [
			{ taskId: undefined, keyId: undefined, reason: "malformedAssignment" },
		]);
	});

	it("refuses without an onRejected callback too", async () => {
		const coordinator = await newCoordinator();
		const verifier = new DidAttestationVerifier({
			resolveDidDocument: async () => null,
		});

		assert.equal(
			await verifier.verify(await sign(coordinator.signer), [COORDINATOR]),
			false,
		);
	});

	it("refuses a key ID that is not <did>#<fragment>", async () => {
		const coordinator = await newCoordinator();
		const harness = harnessFor(documentsOf(coordinator.document));
		const assignment = await sign(coordinator.signer);

		for (const keyId of [
			"hivemind_attestation",
			`${COORDINATOR}#`,
			"#hivemind_attestation",
		]) {
			// Not a URI, which the lexicon requires: only a record from outside can carry it
			const named = {
				...assignment,
				attestation: { ...assignment.attestation, keyId },
			} as unknown as Assignment;
			assert.equal(await harness.verifier.verify(named, [COORDINATOR]), false);
		}
		assert.deepEqual(reasons(harness), [
			"malformedKeyId",
			"malformedKeyId",
			"malformedKeyId",
		]);
	});
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

interface CoordinatorKeys {
	signer: P256AttestationSigner;
	// The PDS's #atproto key, also in the document
	pdsKey: Secp256k1Keypair;
	document: DidDocument;
}

type Lookup = (did: Did, forceRefresh: boolean) => DidDocument | null;

interface Harness {
	verifier: DidAttestationVerifier;
	rejections: AttestationRejection[];
	lookups: Array<{ did: Did; forceRefresh: boolean }>;
}

// A coordinator key and the DID document buildDidDocument publishes for it
async function newCoordinator(): Promise<CoordinatorKeys> {
	const keypair = await P256Keypair.create({ exportable: true });
	const privateKeyHex = Buffer.from(await keypair.export()).toString("hex");
	const signer = await P256AttestationSigner.fromPrivateKeyHex(
		privateKeyHex,
		KEY_ID,
	);
	const pdsKey = await Secp256k1Keypair.create();
	const document = buildDidDocument(
		DEFAULT_IDENTITY_CONFIG,
		{
			alsoKnownAs: ["at://hivemind-network.com"],
			verificationMethods: { atproto: pdsKey.did() },
			services: {
				atproto_pds: {
					type: "AtprotoPersonalDataServer",
					endpoint: "https://pds.hivemind-network.com",
				},
			},
		},
		signer.publicDidKey(),
	);
	return { signer, pdsKey, document };
}

// The assignment as the coordinator writes it: the unsigned fields and their attestation
async function sign(
	signer: P256AttestationSigner,
	unsigned: UnsignedAssignment = UNSIGNED,
): Promise<Assignment> {
	return { ...unsigned, attestation: await signer.sign(unsigned) };
}

// A verifier that records each lookup and refusal
function harnessFor(lookup: Lookup): Harness {
	const rejections: AttestationRejection[] = [];
	const lookups: Harness["lookups"] = [];
	const verifier = new DidAttestationVerifier({
		resolveDidDocument: async (did, forceRefresh) => {
			lookups.push({ did, forceRefresh });
			return lookup(did, forceRefresh);
		},
		onRejected: (rejection) => rejections.push(rejection),
	});
	return { verifier, rejections, lookups };
}

function reasons(harness: Harness): AttestationRejectionReason[] {
	return harness.rejections.map(({ reason }) => reason);
}

// A lookup that answers from fixed documents, by DID
function documentsOf(...documents: DidDocument[]): Lookup {
	return (did) => documents.find(({ id }) => id === did) ?? null;
}

// The document with its #hivemind_attestation entry changed
function withAttestationKey(
	document: DidDocument,
	change: { id?: string; type?: string; publicKeyMultibase?: string },
): DidDocument {
	return {
		...document,
		verificationMethod: document.verificationMethod?.map((method) =>
			method.id.endsWith("#hivemind_attestation")
				? { ...method, ...change }
				: method,
		),
	};
}

// A payload with one field replaced
function withField(
	payload: TypedObject,
	field: string,
	value: unknown,
): TypedObject {
	return {
		...(payload as Record<string, unknown>),
		[field]: value,
	} as unknown as TypedObject;
}

// The same signature with s replaced by n - s: mathematically valid, refused as malleable
function highS(signature: Uint8Array): Uint8Array {
	const s = BigInt(`0x${Buffer.from(signature.subarray(32)).toString("hex")}`);
	const flipped = Buffer.from(
		(P256_ORDER - s).toString(16).padStart(64, "0"),
		"hex",
	);
	return Uint8Array.from([...signature.subarray(0, 32), ...flipped]);
}

// The same signature in DER (ASN.1 SEQUENCE of two INTEGERs) instead of compact r || s
function derEncoded(signature: Uint8Array): Uint8Array {
	const integer = (bytes: Uint8Array): number[] => {
		let start = 0;
		while (start < bytes.length - 1 && bytes[start] === 0) {
			start++;
		}
		const value = [...bytes.subarray(start)];
		const padded = (value[0] ?? 0) & 0x80 ? [0, ...value] : value;
		return [0x02, padded.length, ...padded];
	};
	const body = [
		...integer(signature.subarray(0, 32)),
		...integer(signature.subarray(32)),
	];
	return Uint8Array.from([0x30, body.length, ...body]);
}
