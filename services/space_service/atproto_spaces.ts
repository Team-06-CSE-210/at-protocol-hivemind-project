// AtprotoSpaces: SpaceService (core/protocol/interfaces/internal/space_service.ts) on atproto
// Spaces, with the coordinator's gateway and space authority, and the policies in
// core/protocol/type_definition/policy_types/.
// Task spaces (S6) and both intakes (S1, S2) are implemented; feed spaces (S3) follow, and then
// the class implements all of SpaceService.

import { l } from "@atproto/lex";
import * as hivemind from "../../core/protocol/generated/com/hivemind-network.js";
import {
	type AtprotoGateway,
	type RecordChange,
	SpaceAlreadyExistsError,
	type SpaceAuthority,
	type SpacePolicy,
} from "../../core/protocol/interfaces/internal/atproto_gateway.js";
import type { SpaceService } from "../../core/protocol/interfaces/internal/space_service.js";
import type {
	Assignment,
	Did,
	SpaceRef,
	TaskId,
	TaskState,
} from "../../core/protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../../core/protocol/protocol_config/coordinator_service.js";
import {
	INTAKE_SPACE_KEY,
	offerIntakeSpaceRef,
	requestIntakeSpaceRef,
	SPACE_TYPES,
	taskSpaceRef,
} from "../../core/protocol/protocol_config/space_definition.js";

// What AtprotoSpaces acts with: the coordinator's DID, its gateway and its space authority
export interface AtprotoSpacesContext {
	coordinator: Did;
	gateway: AtprotoGateway;
	authority: SpaceAuthority;
}

// The policies from type_definition/policy_types/, with {coordinator} filled in, one per space
// type this class creates. Feed spaces (S3) add theirs here.
export interface AtprotoSpacePolicies {
	task: SpacePolicy;
	requestIntake: SpacePolicy;
	offerIntake: SpacePolicy;
}

// The intakes are managed spaces: the PDS asks the coordinator's service who may write. A policy
// naming another managing app, or one whose {coordinator} was never filled in, would hide every
// write without an error, so it is refused up front.
function assertCoordinatorManaged(
	name: string,
	policy: SpacePolicy,
	coordinator: Did,
): void {
	const managingApp = coordinatorServiceId(coordinator);
	if (
		policy.$type !== "com.atproto.managedspace.policy" ||
		policy.managingApp !== managingApp
	) {
		throw new Error(
			`AtprotoSpaces: the ${name} policy must be a managed-space policy managed by ${managingApp}`,
		);
	}
}

export class AtprotoSpaces
	implements
		Pick<
			SpaceService,
			| "setUpIntakes"
			| "watchRequestIntake"
			| "watchOfferIntake"
			| "createTaskSpace"
			| "writeTaskState"
			| "assign"
			| "watchTaskSpace"
		>
{
	private readonly coordinator: Did;
	private readonly gateway: AtprotoGateway;
	private readonly authority: SpaceAuthority;

	constructor(
		{ coordinator, gateway, authority }: AtprotoSpacesContext,
		private readonly policies: AtprotoSpacePolicies,
	) {
		// Spaces are addressed by the coordinator's DID and written by its gateway, so both must agree
		if (gateway.did !== coordinator) {
			throw new Error(
				`AtprotoSpaces: the gateway acts as ${gateway.did}, not as the coordinator ${coordinator}`,
			);
		}
		assertCoordinatorManaged(
			"request intake",
			policies.requestIntake,
			coordinator,
		);
		assertCoordinatorManaged("offer intake", policies.offerIntake, coordinator);
		this.coordinator = coordinator;
		this.gateway = gateway;
		this.authority = authority;
	}

	// Create the request intake and the offer intake if they do not exist yet.
	// An intake that exists keeps the policy it was created with (see _space_service.md).
	async setUpIntakes(): Promise<void> {
		await this.createIntake(
			SPACE_TYPES.requestIntake,
			this.policies.requestIntake,
		);
		await this.createIntake(SPACE_TYPES.offerIntake, this.policies.offerIntake);
	}

	private async createIntake(
		type: (typeof SPACE_TYPES)["requestIntake" | "offerIntake"],
		policy: SpacePolicy,
	): Promise<void> {
		try {
			await this.authority.createSpace(type, INTAKE_SPACE_KEY, policy);
		} catch (error) {
			// Created by an earlier run or a retry; the coordinator repeats setup until it succeeds
			if (!(error instanceof SpaceAlreadyExistsError)) {
				throw error;
			}
		}
	}

	// Follow the request intake: the requests already in it, then new, changed and deleted ones.
	// TaskRunner validates the records and checks who wrote them.
	watchRequestIntake(
		onChange: (change: RecordChange) => void,
	): Promise<() => void> {
		return this.watchIntake(
			requestIntakeSpaceRef(this.coordinator),
			hivemind.requester.request.$nsid,
			onChange,
		);
	}

	// Deliver existing and later offers to TaskRunner; it owns validation and collection rules
	watchOfferIntake(
		onChange: (change: RecordChange) => void,
	): Promise<() => void> {
		return this.watchIntake(
			offerIntakeSpaceRef(this.coordinator),
			hivemind.agent.offer.$nsid,
			onChange,
		);
	}

	private watchIntake(
		space: SpaceRef,
		collection: string,
		onChange: (change: RecordChange) => void,
	): Promise<() => void> {
		return this.gateway.watchSpace(space, (change) => {
			// Access is per space, not per collection, so pass on the intake's own records only
			if (change.space === space && change.collection === collection) {
				onChange(change);
			}
		});
	}

	async createTaskSpace(taskId: TaskId, requester: Did): Promise<SpaceRef> {
		const space = taskSpaceRef(this.coordinator, taskId);

		try {
			await this.authority.createSpace(
				SPACE_TYPES.task,
				taskId,
				this.policies.task,
			);
		} catch (error) {
			// The coordinator may retry after creating the space but before adding the requester.
			if (!(error instanceof SpaceAlreadyExistsError)) {
				throw error;
			}
		}

		await this.authority.putMember(space, requester, {
			read: true,
			write: true,
		});

		return space;
	}

	async assign(taskId: TaskId, assignment: Assignment): Promise<void> {
		const space = taskSpaceRef(this.coordinator, taskId);
		const collection = hivemind.coordinator.assignment.$nsid;

		await this.authority.putMember(space, assignment.agent, {
			read: true,
			write: true,
		});

		await this.gateway.putSpaceRecord(
			space,
			collection,
			"self",
			l.asUnknown$TypedObject({ ...assignment, $type: collection }),
		);
	}

	async writeTaskState(taskId: TaskId, state: TaskState): Promise<void> {
		const space = taskSpaceRef(this.coordinator, taskId);
		const collection = hivemind.coordinator.taskState.$nsid;

		await this.gateway.putSpaceRecord(
			space,
			collection,
			"self",
			l.asUnknown$TypedObject({ ...state, $type: collection }),
		);
	}

	watchTaskSpace(
		taskId: TaskId,
		onChange: (change: RecordChange) => void,
	): Promise<() => void> {
		const space = taskSpaceRef(this.coordinator, taskId);
		return this.gateway.watchSpace(space, onChange);
	}
}
