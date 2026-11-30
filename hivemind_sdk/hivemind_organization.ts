import * as hivemind from "../core/protocol/generated/com/hivemind-network.js";
import type {
	OrganizationClient,
	OrganizationClientOptions,
} from "../core/protocol/interfaces/internal/client_lib.js";
import type { RegisterInput } from "../core/protocol/interfaces/internal/coordinator_api.js";
import type {
	Did,
	Registration,
} from "../core/protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../core/protocol/protocol_config/coordinator_service.js";

// HivemindOrganization: the operator's side of Hivemind (OrganizationClient, client_lib.ts).
// Used by: operators and the demo fleet, through their own AtprotoGateway
//
// Implemented: registering as operator and enrolling agents (K1). Declaring feeds and managing
// private allowlists (declareFeed, setFeedMember) follow with K2; then the class implements all
// of OrganizationClient.

export class HivemindOrganization
	implements Pick<OrganizationClient, "registerAsOperator" | "enrollAgent">
{
	constructor(private readonly options: OrganizationClientOptions) {}

	// * * * * * * * * * * * * * * * * * *
	// Registration
	// * * * * * * * * * * * * * * * * * *

	// Register the caller as operator, or return its current registration
	// -> pendingPayment until billing reports a payment, then active; calling it again is the
	//    status check (com.hivemind-network.coordinator.register is idempotent)
	async registerAsOperator(): Promise<Registration> {
		return this.register({ role: "operator" });
	}

	// Enroll an agent this organization operates
	// -> the agent's published profile must name this operator (AgentClient.publishProfile)
	// -> rejects with NotOperator until this operator is active, OperatorMismatch otherwise
	async enrollAgent(agent: Did): Promise<Registration> {
		return this.register({ role: "agent", subject: agent });
	}

	// Call register at the coordinator's service and check the answer with its lexicon
	private async register(input: RegisterInput): Promise<Registration> {
		const { gateway, coordinator } = this.options;
		const output = await gateway.callProcedure(
			coordinatorServiceId(coordinator),
			hivemind.coordinator.register.$nsid,
			input,
		);
		return hivemind.coordinator.defs.registration.parse(output);
	}
}
