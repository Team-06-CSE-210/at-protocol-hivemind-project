import type { Did } from "../interfaces/internal/types.js";

// The coordinator's service entry in its DID document (ADR-006). Requesters, operators and agents
// call the coordinator's XRPC procedures through it; PDSes reach checkUserAccess through it.
// Used by: hivemind_sdk/ (AtprotoGateway.callProcedure), core/coordinator/config/identity_config.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Fragment of the coordinator's service entry, the same for every coordinator, so clients can
// derive it from the coordinator's DID
export const COORDINATOR_SERVICE_FRAGMENT = "hivemind_coordinator";

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Service Identifier
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The coordinator's service identifier, e.g. did:web:hivemind-network.com#hivemind_coordinator
// -> what AtprotoGateway.callProcedure takes as `service`; PdsGateway refuses a bare DID
export function coordinatorServiceId(coordinator: Did): Did {
	return `${coordinator}#${COORDINATOR_SERVICE_FRAGMENT}`;
}
