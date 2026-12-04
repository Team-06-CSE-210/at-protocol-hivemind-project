import type { Did } from "../interfaces/internal/types.js";

// The coordinator's two entries in its DID document (ADR-006). Requesters, operators and agents
// call the coordinator's XRPC procedures through its service entry; PDSes reach checkUserAccess
// through it. Agents check assignments against its attestation key.
// Used by: hivemind_sdk/ (AtprotoGateway.callProcedure, attestation_verifier.ts),
// core/coordinator/config/identity_config.ts, core/coordinator/main.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Fragment of the coordinator's service entry, the same for every coordinator, so clients can
// derive it from the coordinator's DID
export const COORDINATOR_SERVICE_FRAGMENT = "hivemind_coordinator";

// Fragment of the key that signs assignments, the same for every coordinator, so agents know which
// key an assignment must name (attestation.keyId = <did>#hivemind_attestation)
export const ATTESTATION_KEY_FRAGMENT = "hivemind_attestation";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Service Identifier
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The coordinator's service identifier, e.g. did:web:hivemind-network.com#hivemind_coordinator
// -> what AtprotoGateway.callProcedure takes as `service`; PdsGateway refuses a bare DID
export function coordinatorServiceId(coordinator: Did): Did {
	return `${coordinator}#${COORDINATOR_SERVICE_FRAGMENT}`;
}
