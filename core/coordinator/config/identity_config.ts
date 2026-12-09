import {
	ATTESTATION_KEY_FRAGMENT,
	COORDINATOR_SERVICE_FRAGMENT,
} from "../../protocol/protocol_config/coordinator_service.js";

// Who the coordinator is on the network and where it can be reached.
// Used by: main.ts, authentication/, runtime/xrpc_server.ts

export interface IdentityConfig {
	// Handle or DID the coordinator's account logs in with
	readonly accountIdentifier: string;
	// URL of the PDS that hosts the coordinator's account (the Hivemind PDS)
	readonly pdsUrl: string;
	// PLC directory used to resolve did:plc identities
	readonly plcUrl: string;
	// Domain of the coordinator's did:web; its DID document is served at
	// https://<webDomain>/.well-known/did.json
	readonly webDomain: string;
	// Public URL of the coordinator's XRPC server, as named in the DID document
	readonly serviceUrl: string;
	// Fragment of the coordinator service in the DID document; the managed spaces name
	// <did>#<serviceFragment> as their managing app
	readonly serviceFragment: string;
	// Fragment of the key that signs assignments
	readonly attestationKeyFragment: string;
}

// Planned production values; a deployment on another domain overrides them with
// main.js --config <file> (deploy/_deploy.md)
export const DEFAULT_IDENTITY_CONFIG: IdentityConfig = {
	accountIdentifier: "hivemind-network.com",
	pdsUrl: "https://pds.hivemind-network.com",
	plcUrl: "https://plc.directory",
	webDomain: "hivemind-network.com",
	serviceUrl: "https://coordinator.hivemind-network.com",
	// Clients derive the service from the DID (core/protocol/protocol_config/coordinator_service.ts)
	serviceFragment: COORDINATOR_SERVICE_FRAGMENT,
	attestationKeyFragment: ATTESTATION_KEY_FRAGMENT,
};

// The local Hivemind PDS of core/hivemind_pds/start_local.ts (README, On a local PDS): its fixed ports and
// the coordinator account it creates. The coordinator's DID is a did:plc, read at login.
export const LOCAL_IDENTITY_CONFIG: IdentityConfig = {
	...DEFAULT_IDENTITY_CONFIG,
	accountIdentifier: "coordinator.test",
	pdsUrl: "http://localhost:2583",
	plcUrl: "http://localhost:2582",
	serviceUrl: "http://localhost:2590",
};
