# Hivemind SDK

The main interface for building and simulating applications with the Hivemind protocol: what requesters, operators and their agents use to take part. The interfaces are defined in `core/protocol/interfaces/internal/client_lib.ts` (`RequesterClient`, `OrganizationClient`, `AgentClient`, `AgentBehavior`) and `attestation.ts` (`AttestationVerifier`). The SDK implements them on an `AtprotoGateway`, so the same code runs on a real PDS and on the in-memory network.

| File | What it is | Status |
| --- | --- | --- |
| `attestation_verifier.ts` | `DidAttestationVerifier`: checks an assignment's attestation against `#hivemind_attestation` in a trusted coordinator's DID document, with the same encoding as `attestedBytes` in the coordinator's signer. An agent acts only on an assignment it accepts. | done: K5 (#39); used by `AgentAssignmentRunner` in `hivemind_agent.ts` |
| `hivemind_requester.ts` | `HivemindRequester` (`RequesterClient`): registers as requester and writes requests with `submitRequest`, which checks a request against the lexicon and its task type's module and writes it into the coordinator's request intake through the requester's own PDS. `request()` returns a `RequesterTask` (`TaskHandle`) that follows the task space. | done: K3 (#22), K6 (#40) |
| `hivemind_organization.ts` | `HivemindOrganization` (`OrganizationClient`): registers as operator and enrolls agents through the coordinator's `register` procedure, declares feeds (`declareFeed`) and manages private allowlists (`setFeedMember`) | done: K1 (#37), K2 (#38) |
| `hivemind_agent.ts` | `HivemindAgent` (`AgentClient`): publishes the agent's profile and runs `AgentOfferRouter`, which follows the feeds listed in the profile, asks `AgentBehavior.onDispatch`, writes offers and declines, withdraws offers, and declines the agent's other open tasks once it has won one (`declineOthers`). `AgentAssignmentRunner`: once an accepted task's collection ends, opens its task space, acts on a verified assignment through `AgentBehavior.onAssignment` and writes its progress, or calls `onLost` | profile and offers done: K1 (#37), K4 (#26); assignments: K5 (#39), run by `HivemindAgent` |
| `agent_status.ts` | `AgentStatusReporter`: writes the behavior's `status()` into the offer intake as `agent.status` (ADR-017): at start and whenever an assignment starts or ends; in between it looks every `statusIntervalMs` (30 s by default) and writes only what the coordinator's pre-filter would notice (another operational status or capacity, a position 1 km or more from the last one written), or after 5 min without a write. The position rounded to about 500 m, and busy while an assignment runs | run by `HivemindAgent` for a behavior with `status` |
| `assignment_config.ts` | `AssignmentConfig`, `DEFAULT_ASSIGNMENT_CONFIG`: how long an agent looks for the task space of an accepted task (the access window), and the retries of verifications and progress writes | used by `AgentAssignmentRunner` |
| `offer_routing_config.ts` | `OfferRoutingConfig`, `DEFAULT_OFFER_ROUTING_CONFIG`: bounded write retry count and delay | used by `AgentOfferRouter` |
| `task_following_config.ts` | `TaskFollowingConfig`, `DEFAULT_TASK_FOLLOWING_CONFIG`: the wait before the first attempt to follow a task space (500 ms: the coordinator has not opened it yet) and between attempts while the requester cannot read it | used by `RequesterTask` |

## Onboarding

An agent can only follow feed spaces once its operator has enrolled it, and enrollment needs the
agent's published profile, so onboarding runs in this order:

1. `organization.registerAsOperator()` returns `pendingPayment`; once billing reports a payment,
   the same call returns `active`. A coordinator without the payment service
   (`BillingConfig.paymentRequired` false, as `--local` and the demo deployment run it) answers
   `active` right away.
2. `agent.publishProfile()` writes the agent's `agent.profile` (rkey `self`): its operator, task
   types and feeds.
3. `organization.enrollAgent(agentDid)`: the coordinator reads the profile from the agent's repo,
   indexes it and checks that it names the operator; it rejects with `NotOperator` or
   `OperatorMismatch` otherwise.
4. `agent.start()` publishes the profile again and follows its feeds; before step 3 it rejects,
   because the feed spaces refuse the agent.

A feed owner needs no registration: `owner.declareFeed(rkey, declaration)` publishes a
`feed.declaration` under the feed's short name in the owner's public repo, checked with its lexicon
and refused if it names another coordinator than the client's. The coordinator indexes it from
the firehose and creates the feed's space a moment later, so agents that start right after it may
be refused once or twice. Declaring under the same key again updates the feed. For a private feed,
`owner.setFeedMember({ feed, subject, allowed })` adds a requester or agent to its allowlist, or
takes it off (rejects with `FeedNotFound`, `NotFeedOwner` or `SubjectNotRegistered`).

The SDK calls the coordinator at its service identifier, `coordinatorServiceId(coordinator)`
(`did#hivemind_coordinator`, `core/protocol/protocol_config/coordinator_service.ts`), which
`PdsGateway.callProcedure` requires. Registrations are checked with their lexicon.

## Requests and task handles

`HivemindRequester.request -> request intake -> TaskRunner -> task space -> RequesterTask`

1. `requester.register()` registers with the role `requester`; once active, the request intake
   accepts the requester's writes.
2. `requester.request(payload, { selectionMode, maxWaitMs })` writes the request and returns a
   `RequesterTask` that already follows `taskSpaceRef(coordinator, taskId)`.
3. `task.onState`, `onAssignment` and `onProgress` report the task; in choose mode
   `task.select(optionId)` picks an option before `selectBy`; `task.cancel()` deletes the request.

What callers can rely on:

- **Access comes late.** The request write can finish before the coordinator has created the task
  space and added the requester. The handle retries `SpaceAccessDeniedError` with a doubling wait
  (`TaskFollowingConfig`: 50 ms up to 1 s) until it gets in or `close()` is called. It does not give
  up on its own, because the coordinator repeats a failed write until it lands (ADR-007). Any
  other failure rejects `task.ready`. A request from a requester that is not registered stays
  invisible (writes without access, `_communication.md`), so its task space never appears and
  `ready` stays pending: register first.
- **`ready` means the current state is there.** It resolves after the task space's first sync has
  reached the handle (the `watchSpace` contract). A gateway with a revision store
  (`PdsGatewayOptions.revisionStore`) does not replay writers it synced before, so re-following a
  task after a restart (`RequesterTask.follow` with the stored task ID and request record key)
  needs a gateway without one.
- **Listeners get the latest value at once**, then every new one.
- **Records from the wrong writer are dropped:** state and assignment only from the coordinator
  (record key `self`), the assignment only if it names this task and this requester, progress only
  from the assigned agent (record key a TID).
- **Order holds per writer only.** Progress that arrives before the assignment names the agent is
  held back and released once it does.
- **`select` checks first, the coordinator decides.** The handle checks the phase, the option and
  `selectBy` on the requester's clock (the `now` option) before it writes `requester.selection`.
- **The handle closes itself** once the task reached an end phase and the records it still needs
  have arrived: the assignment if an agent was assigned, and for `completed`, or `failed` with
  `failureReason: agentReported`, that agent's final progress. A failure the coordinator decided
  (`agentDidNotStart`, ADR-010; `agentAbandoned`, ADR-024; `offersNotRankable`) has no report to wait for. A task cancelled
  after assignment stays open, because the agent's last progress may still be on its way and no
  sync round is visible; the caller closes it.
  `close()` ends the watch or a pending retry; the last values stay available to new listeners.
- **Not checked:** the assignment's attestation. The agent verifies it before acting (K5).

`tests/hivemind_sdk/hivemind_requester.test.ts` tests the handle against records written by hand;
`tests/coordinator/runtime/task_following.test.ts` runs the requester SDK against `TaskRunner` and
`AtprotoSpaces` in both selection modes.

## Offer routing

`Feed space -> AgentOfferRouter -> offer intake -> AtprotoSpaces.watchOfferIntake -> TaskRunner.handleOfferChange`

`HivemindAgent.start()` creates the router from its options: the agent's Gateway, the coordinator
DID, the feed declaration URIs of its profile, the behavior and `onError`. The router can also be
used on its own, after the onboarding above. It derives addresses with `feedSpaceRef` and
`offerIntakeSpaceRef`.

The router accepts only coordinator-authored dispatches, validates their envelopes with generated
lexicons, and asks the behavior once per task. Duplicate feed deliveries share the same decision.
A deadline update is applied even while the behavior is deciding. Deletion, expiry or `stop()`
prevents a pending answer from being written. Assignment verification and `onLost` are in
`AgentAssignmentRunner` (see Assignments).

An agent holds at most one active task (ADR-008): the coordinator skips the offers of an agent that
is assigned to another task. The router still answers every dispatch that may name it, so an agent may have open
offers on several tasks. Once the agent has won a task, `declineOthers(won)` answers its other open
tasks again with a decline (`declineReason` `busy`) under the same record key, which replaces the
accept, so those tasks can close early. A decision still running, or an accept still being
written, ends in the decline. `withdraw(taskId)` deletes the offer instead; the coordinator does not
count a withdrawn offer as an answer, so the task waits for `respondBy`.

Pre-filtered dispatch (ADR-017): a dispatch may name the agents that may answer (`candidates`).
The router answers it only if it names the agent (`self`); one that does not is left, and answered
if a later batch of the search names the agent. A router without `self` answers only dispatches
that name no one. A behavior that implements `status()` lets the coordinator pick it: `HivemindAgent`
reports that status as described for `agent_status.ts` above, once the feeds are followed.

Two-step offers (ADR-013): a behavior may answer `onDispatch` with a quick estimate (`precision`
`quick`, for a ride in straight lines) and implement `onRefine`. When the coordinator updates the
dispatch with a `refine` list that names the agent (`self`, the agent's DID), the router asks
`onRefine` once and writes the precise offer under the same record key, until `refine.respondBy`.
A refinement asked while the quick answer is still being written is answered once that is done,
also if the write is reported as failed in the end (the error is still reported). An agent that
won another task meanwhile declines instead. A behavior without `onRefine` answers precisely in
`onDispatch`; its offers carry no `precision` and it is never asked. A quick answer from it, or
from a router without `self`, is refused like an invalid accept: reported through `onError`, not
written.

A dispatch closes when the coordinator deletes it or names the agent the task went to
(`assignedAgent`, ADR-018). Once every dispatch of a task is closed and no decision or write is
running, the router forgets the task, so a long-running agent keeps state only for open dispatches
(`trackedTasks` counts them). A closed dispatch does not open again (the delete that follows a
named winner, or a replay of the closed record, changes nothing), and a withdrawal after
collection changes nothing. `onClosed` reports that point with what the intake may hold from the
agent (an accept, a decline, or nothing) and the winner if a dispatch named one, and
`AgentAssignmentRunner.closed` decides there whether the agent won.

Accepts need a payload that the task type's module accepts for the dispatch (`moduleForPayload`,
then `parseOffer` against the dispatch's payload; coarsening keeps what that check reads). The
coordinator would drop a refused accept without telling the agent, so the router reports it
through `onError` and writes nothing. Declines may carry a reason.

A failed key generation or write is retried up to `maxWriteAttempts`, reusing the validated offer
and any key already generated. Each retry rechecks closure and the latest deadline. After exhaustion
the router reports `onError`; a later dispatch delivery can retry the retained offer, a precise
one too, until `refine.respondBy` and without asking `onRefine` again. This retry
state lasts for the router instance, not across process restarts. After a restart, a dispatch that
is still open is answered again under a new key; the coordinator takes that as a new offer from the
agent, which replaces its earlier one. `withdraw(taskId)` closes a pending decision immediately,
waits for any offer write already in flight, and deletes the agent's own record with bounded
retries. Concurrent restarts wait for shutdown to finish; partial startup releases earlier
subscriptions. The behavior receives a copy of the dispatch so it cannot change routing identity or
deadlines.

`onSent` means the Gateway write completed, not that the coordinator accepted the offer. A PDS can
accept a write that stays invisible because the agent lacks space access (see `_communication.md`).
The coordinator separately checks eligibility, the task phase and deadline, and task-specific terms.

`tests/hivemind_sdk/hivemind_agent.test.ts` exercises the router and `AgentAssignmentRunner` on
`LocalSimGateway`, including one ride through `TaskRunner` until `completed` ends the task.
`tests/coordinator/runtime/offer_routing.test.ts` connects it to the existing coordinator collector;
request routing and ranking use existing test fixtures because those are separate work packages.

## Assignments

`AgentOfferRouter.onClosed -> AgentAssignmentRunner -> task space -> AttestationVerifier -> AgentBehavior.onAssignment -> agent.progress`

`HivemindAgent` creates `AgentAssignmentRunner` from its `AgentClientOptions` and wires it to the
router: `onClosed` to `closed`, and `declineOthers` to `AgentOfferRouter.declineOthers`.
Its optional second argument, `HivemindAgentDependencies`, takes the `AttestationVerifier`. By
default it is a `DidAttestationVerifier` that resolves DID documents on the network
(`IdResolver` with a `MemoryCache`); a local network with made-up DIDs passes its own, as the
tests do. `stop()` stops both and waits for an assignment being carried out.

Once a task the agent accepted closes, the runner decides (`task_lifecycle.md`, Who learns what).
A dispatch that named another agent as the winner means the agent lost: `onLost` is called without
a look at the task space (ADR-018). One that named this agent means it won, and the runner opens
the task space, which the coordinator let it into before it closed the dispatch. Without a named
winner (dispatches deleted by a coordinator before ADR-018, or a closing update the feed replaced
before the agent read it) the runner opens the task space once: access means the agent won, a
refusal (`SpaceAccessDeniedError`) that it lost (ADR-016). Only a failure to reach the space host
is tried again, waiting 1 s, doubling up to 8 s, for an access window of two minutes by default
(`AssignmentConfig`). A task the agent declined cannot be won: it counts as lost as soon as it
closes, without a look at its task space. Access can come before the assignment record, which the
runner then waits for.

Only an assignment record written by the coordinator is taken, once per task. The runner acts on it
only if its attestation verifies against a trusted coordinator, it names this agent and this task,
and no other assignment is being carried out (ADR-008). A refused verification is tried again,
because a DID document may be unreachable for a moment. Anything refused is reported through
`onError` and not acted on. Before `onAssignment` runs, the agent's other open tasks are declined
(`declineOthers`, ADR-008). Each call of the `ProgressReporter` writes one `agent.progress` record into the task
space under a new key, retried with the same key; the behavior reports `accepted` first and ends
with `completed` or `failed`.

An agent restarted in the middle of a task does not take the task up again: it answered the
dispatch in an earlier life, so the closed dispatch is none of its business now. Its first status
says `available`, and the coordinator ends the task as `failed` (`agentAbandoned`) once its abandon
window has passed, so the agent is asked again (ADR-024).

The runner keeps following the task space while the behavior carries the task out. Once the
coordinator's `taskState` shows an end phase, for example `cancelled` after the requester deleted
its request, the `ProgressReporter` rejects instead of writing, because nobody writes to an ended
task's space (`task_lifecycle.md`). A behavior therefore stops at its next report, and the agent is
free for its next assignment. An assignment whose task has already ended is not started.
`AgentBehavior` has no way to stop a behavior between two reports.

## Rules

- The SDK imports from `core/protocol/` only, never from `core/coordinator/`.
- Payloads are checked with the module of their task type (`moduleForPayload` in `core/protocol/type_definition/task_types/task_index.ts`), so the SDK works for every task type the coordinator supports.
- A request's record key is a fresh TID; the task ID is a separate field the requester chooses (`createTaskId`), so it knows its task space before the coordinator answers.
- An assignment is verified exactly as read from its task space, before its payloads are parsed: parsing could change the signed bytes.
