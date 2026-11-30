import * as hivemind from "../core/protocol/generated/com/hivemind-network.js";
import type { OrganizationClientOptions } from "../core/protocol/interfaces/internal/client_lib.js";
import type { RegisterInput } from "../core/protocol/interfaces/internal/coordinator_api.js";
import type {
	Did,
	Registration,
} from "../core/protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../core/protocol/protocol_config/coordinator_service.js";

export class HivemindOrganization {
	constructor(private readonly options: OrganizationClientOptions) {}

	async registerAsOperator(): Promise<Registration> {
		return this.register({ role: "operator" });
	}

	// The agent's public profile must already name this operator.
	async enrollAgent(agent: Did): Promise<Registration> {
		return this.register({ role: "agent", subject: agent });
	}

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
