import type { AtprotoGateway } from "./atproto_gateway.js";
import type {
	AgentProfile,
	AgentProgress,
	AgentSnapshot,
	Assignment,
	AtUri,
	Did,
	Dispatch,
	Draft,
	FeedDeclaration,
	FeedMember,
	GeoPoint,
	Registration,
	TaskId,
	TaskState,
	TypedObject,
} from "./types.js";

/*
 * The SDK (hivemind_sdk/): how requesters, agents and organizations take part without handling
 * spaces, credentials or signatures themselves. Used by demo/ (simulated taxis), view/ (rider
 * app) and, later, outside operators.
 */

// Agent side

/** What an operator implements to run an agent. The SDK does everything else. */
export interface AgentBehavior {
	/** Decide on a dispatch before its respondBy. Called once per dispatch the agent can read. */
	onDispatch(dispatch: Dispatch): Promise<OfferAnswer>;
	/**
	 * Two-step offers (ADR-013): make a quick offer precise. Called when the coordinator names this
	 * agent in the dispatch's refine list, for an accept the agent answered with precision quick;
	 * the answer must be written before refine.respondBy. An agent without it answers precisely
	 * in onDispatch, and is never asked: the SDK refuses its quick answers.
	 */
	onRefine?(dispatch: Dispatch): Promise<OfferAnswer>;
	/** Carry out an assignment whose attestation has already been verified. Finish with completed or failed. */
	onAssignment(assignment: Assignment, report: ProgressReporter): Promise<void>;
	/** A dispatch this agent answered closed without assigning it. */
	onLost?(taskId: TaskId): void;
	/**
	 * Pre-filtered dispatch (ADR-017): the agent's state now, which the SDK reports to the
	 * coordinator as agent.status at AgentClientOptions.statusIntervalMs and whenever an assignment
	 * starts or ends; the coordinator names the agents that fit a task best in its dispatches. The
	 * SDK rounds the position to about 500 m, and reports busy while an assignment runs. Without
	 * it no status is reported, and the agent is asked only where too few with one fit a task.
	 */
	status?(): AgentStatusDraft;
}

/** What a behavior says of its state; the SDK adds the time and coarsens the position. */
export interface AgentStatusDraft {
	operationalStatus: "available" | "busy" | "charging" | "maintenance";
	position?: GeoPoint;
	/** In a task type's terms, e.g. com.hivemind-network.mobility.ride#capacity with $type. */
	capacity?: TypedObject;
}

export type OfferAnswer =
	| {
			decision: "accept";
			payload: TypedObject;
			snapshot?: AgentSnapshot;
			// quick: an estimate the agent makes precise when asked (onRefine); none: precise
			precision?: "quick" | "precise";
	  }
	| { decision: "decline"; declineReason?: string; snapshot?: AgentSnapshot };

export type ProgressReporter = (
	progress: Draft<AgentProgress>,
) => Promise<void>;

export interface AgentClientOptions {
	gateway: AtprotoGateway;
	coordinator: Did;
	profile: Draft<AgentProfile>;
	behavior: AgentBehavior;
	/** Coordinators whose assignments this agent accepts. */
	trustedCoordinators: Did[];
	/** Failures in background work, e.g. a dispatch that could not be answered. */
	onError(error: unknown): void;
	/** Inject time for tests and simulations; defaults to the system clock. */
	now?: () => Date;
	/**
	 * Real milliseconds between two status reports (AgentBehavior.status), asked again before each
	 * one, so a simulation can change it as it runs; 30 s by default.
	 */
	statusIntervalMs?: number | (() => number);
}

/**
 * Onboarding happens in this order: the agent publishes its profile, its operator enrolls it
 * (`OrganizationClient.enrollAgent`, which checks that the profile names the operator), and then
 * the agent starts. Feed spaces only let an enrolled agent in.
 */
export interface AgentClient {
	/** Publish or replace the agent's public profile (rkey `self`) and return its AT-URI. */
	publishProfile(): Promise<AtUri>;
	/**
	 * Publish the profile, follow the feed spaces it lists and answer dispatches through the behavior.
	 * Rejects if a feed space cannot be followed, e.g. before the operator enrolled the agent; the
	 * profile is published first either way.
	 */
	start(): Promise<void>;
	/** Stop following the feeds and wait for answers already being written. */
	stop(): Promise<void>;
}

// Requester side

export interface RequesterClientOptions {
	gateway: AtprotoGateway;
	coordinator: Did;
	/** Inject time for tests and simulations; defaults to the system clock. */
	now?: () => Date;
}

export interface RequesterClient {
	register(): Promise<Registration>;
	/** Choose a fresh task ID, write the request into the request intake space and follow the task space. */
	/**
	 * widestSearch: start at the coordinator's widest search (taskState#search, ADR-017), e.g. for
	 * a request the requester keeps after the widest search found no agent.
	 */
	request(
		payload: TypedObject,
		options?: {
			selectionMode?: "auto" | "choose";
			maxWaitMs?: number;
			widestSearch?: boolean;
		},
	): Promise<TaskHandle>;
}

export interface TaskHandle {
	readonly taskId: TaskId;
	/** Resolves after the task space's first sync; rejects if following fails for a reason other than the space not being ready yet. */
	readonly ready: Promise<void>;
	/** Each listener returns a function that removes it. */
	onState(listener: (state: TaskState) => void): () => void;
	onAssignment(listener: (assignment: Assignment) => void): () => void;
	onProgress(listener: (progress: AgentProgress) => void): () => void;
	/**
	 * Write `requester.selection` for one of the ranked options (choose mode). Rejects unless the task
	 * awaits a selection, the option is one of its options and `selectBy` has not passed.
	 */
	select(optionId: string): Promise<void>;
	/** Delete the request, which cancels the task. */
	cancel(): Promise<void>;
	/**
	 * Stop following the task and release the space watch. Cached values remain available to new
	 * listeners. The handle closes itself once the task ended and its last records arrived, except
	 * a task cancelled after assignment, whose agent may still report progress.
	 */
	close(): void;
}

// Organization side (operators and feed owners)

export interface OrganizationClientOptions {
	gateway: AtprotoGateway;
	coordinator: Did;
}

export interface OrganizationClient {
	registerAsOperator(): Promise<Registration>;
	/** The agent's profile must already name this organization as its operator. */
	enrollAgent(agent: Did): Promise<Registration>;
	/** Publish or update a feed declaration; returns its AT-URI. Feed owners need no registration. */
	declareFeed(
		rkey: string,
		declaration: Draft<FeedDeclaration>,
	): Promise<AtUri>;
	setFeedMember(member: FeedMember): Promise<void>;
}
