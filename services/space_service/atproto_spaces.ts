// AtprotoSpaces: SpaceService (core/protocol/interfaces/internal/space_service.ts) on atproto
// Spaces, with the coordinator's gateway and space authority, and the policies in
// core/protocol/type_definition/policy_types/.
// Implements all of SpaceService: both intakes (S1, S2), feed spaces (S3) and task spaces (S6).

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
	AtUri,
	Did,
	Dispatch,
	SpaceRef,
	TaskId,
	TaskState,
} from "../../core/protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../../core/protocol/protocol_config/coordinator_service.js";
import {
	feedKeyOf,
	feedSpaceRef,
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
// type this class creates.
export interface AtprotoSpacePolicies {
	task: SpacePolicy;
	requestIntake: SpacePolicy;
	offerIntake: SpacePolicy;
	feed: SpacePolicy;
}

// The intakes and feed spaces are managed spaces: the PDS asks the coordinator's service who may
// write to an intake and who may read a feed. A policy naming another managing app, or one whose
// {coordinator} was never filled in, would hide every write or lock out every agent without an
// error, so it is refused up front.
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

export class AtprotoSpaces implements SpaceService {
	private readonly coordinator: Did;
	private readonly gateway: AtprotoGateway;
	private readonly authority: SpaceAuthority;

	// Check the context and the policies up front; the constructor creates no space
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
		assertCoordinatorManaged("feed", policies.feed, coordinator);
		this.coordinator = coordinator;
		this.gateway = gateway;
		this.authority = authority;
	}

	// * * * * * * * * * * * * * * * * * *
	// Intakes (S1, S2)
	// * * * * * * * * * * * * * * * * * *

	// Create the request intake and the offer intake if they do not exist yet.
	// An intake that exists keeps the policy it was created with (see _space_service.md).
	async setUpIntakes(): Promise<void> {
		await this.createSpaceIfMissing(
			SPACE_TYPES.requestIntake,
			INTAKE_SPACE_KEY,
			this.policies.requestIntake,
		);
		await this.createSpaceIfMissing(
			SPACE_TYPES.offerIntake,
			INTAKE_SPACE_KEY,
			this.policies.offerIntake,
		);
	}

	// Every space this class creates is created this way: a space that exists was created by an
	// earlier run or a retry (the coordinator repeats a write until it succeeds, ADR-007), and
	// keeps the policy it was created with
	private async createSpaceIfMissing(
		type: (typeof SPACE_TYPES)[keyof typeof SPACE_TYPES],
		key: string,
		policy: SpacePolicy,
	): Promise<void> {
		try {
			await this.authority.createSpace(type, key, policy);
		} catch (error) {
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
			[hivemind.requester.request.$nsid],
			onChange,
		);
	}

	// Follow the offer intake: the offers and agent statuses (ADR-017) already in it, then new,
	// changed and deleted ones. TaskRunner validates them, checks the agents and the deadlines.
	watchOfferIntake(
		onChange: (change: RecordChange) => void,
	): Promise<() => void> {
		return this.watchIntake(
			offerIntakeSpaceRef(this.coordinator),
			[hivemind.agent.offer.$nsid, hivemind.agent.status.$nsid],
			onChange,
		);
	}

	// Follow one intake and pass on its own collections only
	private watchIntake(
		space: SpaceRef,
		collections: readonly string[],
		onChange: (change: RecordChange) => void,
	): Promise<() => void> {
		return this.gateway.watchSpace(space, (change) => {
			// Access is per space, not per collection, so pass on the intake's own records only
			if (change.space === space && collections.includes(change.collection)) {
				onChange(change);
			}
		});
	}

	// * * * * * * * * * * * * * * * * * *
	// Feed spaces (S3)
	// * * * * * * * * * * * * * * * * * *

	// Create the space behind a feed declaration if it does not exist yet. Agents compute the same
	// address from the declaration URI in their profile; who may read is the coordinator's answer
	// to the PDS (eligible agents), so the space has no member list.
	async setUpFeedSpace(feed: AtUri): Promise<SpaceRef> {
		await this.createSpaceIfMissing(
			SPACE_TYPES.feed,
			await feedKeyOf(feed),
			this.policies.feed,
		);
		return feedSpaceRef(this.coordinator, feed);
	}

	// Write a task's call for offers into a feed space, keyed by the task ID, so writing it again
	// replaces it. TaskRunner builds the dispatch: coarsened, without the requester.
	async writeDispatch(feed: AtUri, dispatch: Dispatch): Promise<void> {
		const collection = hivemind.coordinator.dispatch.$nsid;
		await this.gateway.putSpaceRecord(
			await feedSpaceRef(this.coordinator, feed),
			collection,
			dispatch.taskId,
			l.asUnknown$TypedObject({ ...dispatch, $type: collection }),
		);
	}

	// Delete a task's dispatch: the call for offers is over. Deleting a dispatch that is already
	// gone, or was never written, succeeds on both gateways, so a repeated close changes nothing.
	async closeDispatch(feed: AtUri, taskId: TaskId): Promise<void> {
		await this.gateway.deleteSpaceRecord(
			await feedSpaceRef(this.coordinator, feed),
			hivemind.coordinator.dispatch.$nsid,
			taskId,
		);
	}

	// * * * * * * * * * * * * * * * * * *
	// Task spaces (S6)
	// * * * * * * * * * * * * * * * * * *

	// Create a task's space with its requester as a member who reads and writes (the selection)
	async createTaskSpace(taskId: TaskId, requester: Did): Promise<SpaceRef> {
		const space = taskSpaceRef(this.coordinator, taskId);

		// A retry may come after creating the space but before adding the requester
		await this.createSpaceIfMissing(
			SPACE_TYPES.task,
			taskId,
			this.policies.task,
		);

		await this.authority.putMember(space, requester, {
			read: true,
			write: true,
		});

		return space;
	}

	// Let the assigned agent into the task space, then write the assignment it acts on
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

	// Write or replace the task's state, which the requester and the agent follow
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

	// Follow a task space: the requester's selection and the agent's progress
	watchTaskSpace(
		taskId: TaskId,
		onChange: (change: RecordChange) => void,
	): Promise<() => void> {
		const space = taskSpaceRef(this.coordinator, taskId);
		return this.gateway.watchSpace(space, onChange);
	}
}
