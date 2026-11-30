# Hivemind SDK

The main interface for building and simulating applications with the Hivemind protocol: what requesters, operators and their agents use to take part. The interfaces are defined in `core/protocol/interfaces/internal/client_lib.ts` (`RequesterClient`, `OrganizationClient`, `AgentClient`, `AgentBehavior`) and `attestation.ts` (`AttestationVerifier`). The SDK implements them on an `AtprotoGateway`, so the same code runs on a real PDS and on the in-memory network.

| File | What it is | Status |
| --- | --- | --- |
| `hivemind_requester.ts` | `submitRequest(dependencies, payload, options)`: checks a request against the lexicon and its task type's module, writes it into the coordinator's request intake through the requester's own PDS, and returns the task ID and the record key. `RequesterClient` (register, request, task handle) builds on it. | `submitRequest` done; the rest is K3 (#22) and K6 (#40) |
| `hivemind_organization.ts` | `HivemindOrganization` (`OrganizationClient`): registers as operator and enrolls agents through the coordinator's `register` procedure; later declares feeds and manages private allowlists | registration done: K1 (#37); `declareFeed` and `setFeedMember` are K2 (#38) |
| `hivemind_agent.ts` | `HivemindAgent` (`AgentClient`): publishes the agent's profile and runs `AgentOfferRouter`, which follows the feeds listed in the profile, asks `AgentBehavior.onDispatch`, writes offers and declines, and withdraws offers | profile and offers done: K1 (#37), K4 (#26); assignment handling is K5 (#39) |
| `offer_routing_config.ts` | `OfferRoutingConfig`, `DEFAULT_OFFER_ROUTING_CONFIG`: bounded write retry count and delay | used by `AgentOfferRouter` |

## Onboarding

An agent can only follow feed spaces once its operator has enrolled it, and enrollment needs the
agent's published profile, so onboarding runs in this order:

1. `organization.registerAsOperator()` returns `pendingPayment`; once billing reports a payment,
   the same call returns `active`.
2. `agent.publishProfile()` writes the agent's `agent.profile` (rkey `self`): its operator, task
   types and feeds.
3. `organization.enrollAgent(agentDid)`: the coordinator reads the profile from the agent's repo,
   indexes it and checks that it names the operator; it rejects with `NotOperator` or
   `OperatorMismatch` otherwise.
4. `agent.start()` publishes the profile again and follows its feeds; before step 3 it rejects,
   because the feed spaces refuse the agent.

The SDK calls the coordinator at its service identifier, `coordinatorServiceId(coordinator)`
(`did#hivemind_coordinator`, `core/protocol/protocol_config/coordinator_service.ts`), which
`PdsGateway.callProcedure` requires. Registrations are checked with their lexicon.

## Offer routing

`Feed space -> AgentOfferRouter -> offer intake -> AtprotoSpaces.watchOfferIntake -> TaskRunner.handleOfferChange`

`HivemindAgent.start()` creates the router from its options: the agent's Gateway, the coordinator
DID, the feed declaration URIs of its profile, the behavior and `onError`. The router can also be
used on its own, after the onboarding above. It derives addresses with `feedSpaceRef` and
`offerIntakeSpaceRef`.

The router accepts only coordinator-authored dispatches, validates their envelopes with generated
lexicons, and asks the behavior once per task. Duplicate feed deliveries share the same decision.
A deadline update is applied even while the behavior is deciding. Deletion, expiry or `stop()`
prevents a pending answer from being written. Assignment verification and `onLost` belong to K5.

An agent holds at most one active task (ADR-008): the coordinator skips the offers of an agent that
is assigned to another task. The router still answers every dispatch, so an agent may have open
offers on several tasks. Once K5 sees that the agent won a task, it should withdraw the agent's
other open offers with `withdraw(taskId)`, so those tasks can close early.

Once every dispatch of a task is deleted and no decision or write is running, the router forgets
the task, so a long-running agent keeps state only for open dispatches (`trackedTasks` counts
them). A deleted dispatch does not come back, and a withdrawal after collection changes nothing.
K5's check whether the agent won belongs at the same point.

Accepts need a payload that the task type's module accepts for the dispatch (`moduleForPayload`,
then `parseOffer` against the dispatch's payload; coarsening keeps what that check reads). The
coordinator would drop a refused accept without telling the agent, so the router reports it
through `onError` and writes nothing. Declines may carry a reason.

A failed key generation or write is retried up to `maxWriteAttempts`, reusing the validated offer
and any key already generated. Each retry rechecks closure and the latest deadline. After exhaustion
the router reports `onError`; a later dispatch delivery can retry the retained offer. This retry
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

`tests/hivemind_sdk/hivemind_agent.test.ts` exercises the router on `LocalSimGateway`.
`tests/coordinator/runtime/offer_routing.test.ts` connects it to the existing coordinator collector;
request routing and ranking use existing test fixtures because those are separate work packages.

## Rules

- The SDK imports from `core/protocol/` only, never from `core/coordinator/`.
- Payloads are checked with the module of their task type (`moduleForPayload` in `core/protocol/type_definition/task_types/task_index.ts`), so the SDK works for every task type the coordinator supports.
- A request's record key is a fresh TID; the task ID is a separate field the requester chooses (`createTaskId`), so it knows its task space before the coordinator answers.
