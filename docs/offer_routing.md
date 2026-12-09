# Offer routing

Offer routing connects a coordinator's call for offers to the agents that can answer it, then
returns their answers to the coordinator. In the architecture diagram this is K4 (feed spaces
to the offer intake) and S2 (offer intake to the coordinator). The original implementation was
introduced in [PR #49](https://github.com/Team-06-CSE-210/at-protocol-hivemind-project/pull/49).
This guide also describes the extensions now integrated into the SDK and coordinator.

## Record flow

```mermaid
sequenceDiagram
    participant C as Coordinator
    participant F as Feed space
    participant A as AgentOfferRouter
    participant B as AgentBehavior
    participant I as Offer intake
    participant S as Task store
    C->>F: Write coordinator.dispatch
    F-->>A: Gateway watchSpace callback
    A->>B: onDispatch(dispatch)
    B-->>A: Accept with terms, or decline
    A->>I: Gateway putSpaceRecord(agent.offer)
    I-->>C: watchOfferIntake callback
    C->>C: Validate author, task, deadline and terms
    C->>S: Store the agent's answer against the task
```

The arrows between a participant and a space go through `AtprotoGateway`. The local simulation
and the PDS implementation share that interface; the router does not create its own transport.

## Responsibilities

| Component | Responsibility |
| --- | --- |
| [AgentOfferRouter](../hivemind_sdk/hivemind_agent.ts) | Follow feeds, validate dispatches, ask the behavior, write or withdraw answers, and retain pending state for retries. `HivemindAgent` wires it into the complete agent client. |
| [AgentBehavior](../core/protocol/interfaces/internal/client_lib.ts) | Decide whether to accept and supply application-specific terms. For example, [TaxiBehavior](../demo/autonomous_taxi/simulation/taxi_behavior.ts) calculates a ride's pickup time and price. |
| [AtprotoSpaces](../services/space_service/atproto_spaces.ts) | Create the intakes through `setUpIntakes()` and forward offer-record changes through `watchOfferIntake()`. |
| [TaskRunner](../core/coordinator/runtime/task_runner.ts) | Validate incoming answers, check eligibility and task state, store offers, handle withdrawals and recover failed storage operations. |
| [Space address helpers](../core/protocol/protocol_config/space_definition.ts) | Derive feed and intake addresses consistently for every participant. |

The router packages and delivers an answer; the behavior decides its terms. Ranking and assignment
are subsequent parts of the task lifecycle, described in [task_lifecycle.md](../core/protocol/interfaces/external/task_lifecycle.md).

## Before an agent can answer

The coordinator must have its spaces and access checks available. The operator and agent must
have the required registration, and the agent's published profile must list the feeds it serves.
A private feed also requires the appropriate allowlist entry. See the
[SDK onboarding sequence](../hivemind_sdk/_hivemind_sdk.md#onboarding).

The coordinator publishes a dispatch containing the task ID, coarsened request payload and answer
deadline. Agents accept dispatch records only from the configured coordinator and followed feeds.
When a dispatch lists `candidates`, the router answers only if its own DID (`self`) is listed;
a later dispatch update can invite an agent that was not in an earlier batch.

## Answers and record identity

An `agent.offer` record carries the task ID, decision, creation time and, for an accept, the
application's offer payload. A decline can carry a reason such as `busy`. The generated lexicon
checks the envelope; accepted terms also pass the task type module's `parseOffer` checks.

Two identifiers have different jobs:

- **Task ID:** correlates the request, dispatches, offers and eventual task state.
- **Offer record key:** identifies this agent's record in the intake. The SDK generates a TID
  and reuses it for retries, so a lost write acknowledgement does not create another record.

The coordinator gets the author's DID from the Gateway's `RecordChange`, rather than trusting
an author field inside the offer. The offer intake is private: agents write their answers there;
the coordinator reads them. Agents do not inspect competing offers.

## Deadlines, duplicates and refinement

Dispatches for one task can arrive through several feeds. The router shares the pending decision
across those deliveries. It applies deadline updates even while the behavior is deciding, then
checks the latest deadline and closure state before writing or retrying.

Two-step offers add an optional refinement round. A behavior with `onRefine` can first answer with
`precision: quick`. A later dispatch names the agents asked for refinement and its deadline;
the router writes the precise answer under the same record key. A behavior without `onRefine`
answers precisely in `onDispatch`. See ADR-013 in [the architecture decisions](ADR.md).

The coordinator checks the task phase, deadline, agent eligibility and terms independently of
the SDK. A newer offer from the same agent can replace its earlier answer. Arrival order, rather
than storage success, decides which pending retry is superseded:

| Sequence | Required result |
| --- | --- |
| A is stored; newer B fails to store; B retries | B can replace A. A's different record key does not make it newer. |
| B fails to store; later C arrives before B retries | B's retry is superseded, even if C's first storage attempt also fails. |

## Failures and withdrawal

Agent write retries use [OfferRoutingConfig](../hivemind_sdk/offer_routing_config.ts): by default,
three attempts with 250 ms between attempts. They reuse the validated answer and generated key.
An exhausted retry reports `onError`; a subsequent dispatch delivery can retry retained work.
Coordinator storage retries use the delays in [TasksConfig](../core/coordinator/config/tasks_config.ts)
while the change can still affect its collecting task. They recheck state and supersession.

`withdraw(taskId)` closes pending work, waits for a write already in flight, then deletes the
offer record. Deletion also handles a write that persisted despite a failed acknowledgement.
The coordinator observes the deletion and removes that answer while collecting. Withdrawal
does not count as a decline: once an agent wins another task, `declineOthers(won)` writes `busy`
declines for its other open tasks so they can finish collecting early.

`onSent` confirms completion of a Gateway write, not acceptance by the coordinator. A PDS may
accept a write that readers never see because the writer lacks access. Check registration and
space policy when a write completes but no offer arrives. Retry state is held in memory, and
following a space with saved revisions after a restart may resume rather than replay old records.
See [the communication contract](../core/protocol/communication/_communication.md).

## Validation and an example

After installing the pinned dependencies with Node.js 24, build and run the focused tests:

```bash
npm ci
npm run build
node --test dist/tests/hivemind_sdk/hivemind_agent.test.js dist/tests/coordinator/runtime/offer_routing.test.js dist/tests/coordinator/runtime/two_step_offers.test.js
```

The suites cover dispatch handling, accept/decline delivery, storage, withdrawal, deadlines,
duplicate deliveries, retries and optional refinement. `npm test` runs the broader suite,
including tests that start a local PDS.

For an illustrative ride, an agent receives a dispatch, its behavior offers pickup in 3 minutes
for $14.50, and the SDK writes those terms into the offer intake. The coordinator validates and
stores the answer against the task. A later withdrawal deletes that record and removes the
answer from a task that is still collecting. The requester's exact locations and execution of
the winning assignment belong to the subsequent task-space flow.
