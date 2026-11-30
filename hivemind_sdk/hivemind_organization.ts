import { l } from "@atproto/lex";
import * as hivemind from "../core/protocol/generated/com/hivemind-network.js";
import type {
	OrganizationClient,
	OrganizationClientOptions,
} from "../core/protocol/interfaces/internal/client_lib.js";
import type { RegisterInput } from "../core/protocol/interfaces/internal/coordinator_api.js";
import type {
	AtUri,
	Did,
	Draft,
	FeedDeclaration,
	FeedMember,
	Registration,
} from "../core/protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../core/protocol/protocol_config/coordinator_service.js";

// HivemindOrganization: the side of Hivemind that operators and feed owners use
// (OrganizationClient, client_lib.ts): registering as operator and enrolling agents (K1),
// declaring feeds and managing private allowlists (K2).
// Used by: operators, feed owners and the demo, through their own AtprotoGateway

export class FeedDeclarationError extends Error {}

export class HivemindOrganization implements OrganizationClient {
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

	// * * * * * * * * * * * * * * * * * *
	// Feeds
	// * * * * * * * * * * * * * * * * * *

	// Publish or update a feed declaration in the caller's public repo; returns its AT-URI
	// -> the record key is the feed's short name; publishing under it again updates the feed
	// -> the declaration names this client's coordinator; one naming another is refused, since
	//    that coordinator would serve it
	// -> the coordinator indexes it from the firehose and creates its feed space, so agents can
	//    follow it a moment later; feed owners need no registration
	async declareFeed(
		rkey: string,
		declaration: Draft<FeedDeclaration>,
	): Promise<AtUri> {
		const { gateway, coordinator } = this.options;
		if (declaration.coordinator !== coordinator) {
			throw new FeedDeclarationError(
				`The declaration names ${declaration.coordinator}, not this client's coordinator ${coordinator}`,
			);
		}
		const collection = hivemind.feed.declaration.$nsid;
		const record = hivemind.feed.declaration.main.parse({
			...structuredClone(declaration),
			$type: collection,
			createdAt: l.toDatetimeString(new Date()),
		});
		return gateway.putRecord(collection, rkey, l.asUnknown$TypedObject(record));
	}

	// Allow a requester or agent on one of the caller's private feeds, or take it off again
	// -> rejects with FeedNotFound, NotFeedOwner or SubjectNotRegistered (setFeedMember lexicon)
	async setFeedMember(member: FeedMember): Promise<void> {
		const { gateway, coordinator } = this.options;
		await gateway.callProcedure(
			coordinatorServiceId(coordinator),
			hivemind.coordinator.setFeedMember.$nsid,
			hivemind.coordinator.defs.feedMember.parse(member),
		);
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
