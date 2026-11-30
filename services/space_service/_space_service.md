# Space Service

Carries out the coordinator's space operations through `SpaceService` (`core/protocol/interfaces/internal/space_service.ts`): setting up and following the request intake and the offer intake, writing and closing dispatches in feed spaces, creating task spaces, writing task states and assignments, and following task spaces.

| File | What it is |
| --- | --- |
| `atproto_spaces.ts` | `AtprotoSpaces`: the operations on atproto Spaces, using the coordinator's `AtprotoGateway` and `SpaceAuthority`. |

| Operations | Status |
| --- | --- |
| Task spaces: `createTaskSpace`, `writeTaskState`, `assign`, `watchTaskSpace` | done (S6, #29) |
| Intakes: `setUpIntakes` (both intakes), `watchRequestIntake` | done (S1, #23) |
| Offer intake: `watchOfferIntake` | done (S2, #27) |
| Feed spaces: `setUpFeedSpace`, `writeDispatch`, `closeDispatch` | done (S3, #25) |

Every write must be idempotent: the coordinator repeats a write until it succeeds, also after a restart, so a second call with the same input must leave the same result and must not fail because the first one already succeeded (ADR-007). Creating a space that exists rejects with `SpaceAlreadyExistsError` on both gateways; the service treats it as success. Members, the `self` records and dispatches (keyed by task ID) are put, so writing them again changes nothing. Deleting a record that is not there succeeds on both gateways, so `closeDispatch` on a dispatch that is already closed, or was never written, changes nothing.

`AtprotoSpaces` takes its context, `{ coordinator, gateway, authority }` (the gateway must act as the coordinator's DID), and one policy per space type it creates (`AtprotoSpacePolicies`: `task`, `requestIntake`, `offerIntake`, `feed`), loaded from `core/protocol/type_definition/policy_types/` with `{coordinator}` filled in. The constructor refuses an intake or feed policy that is not a managed-space policy managed by the coordinator's own service (`<did>#hivemind_coordinator`), because the PDS would otherwise ask the wrong service who may write to an intake or read a feed, and hide every write or lock out every agent without an error. `tests/services/space_service/space_policies.ts` loads all of them for tests.

`watchRequestIntake` passes on only `com.hivemind-network.requester.request` records from the request intake itself. Access is per space, not per collection, so a requester can write other collections there; `TaskRunner` still validates each request and checks its author's role.

Feed spaces: `setUpFeedSpace(feed)` creates the space at `feedSpaceRef(coordinator, feed)`, keyed by `feedKeyOf(feed)`, the address agents compute from the feeds in their profile. `PublicIndexer` calls it for every feed declaration it indexes. A feed space has no member list: the PDS asks the coordinator, and `checkUserAccess` lets only eligible agents read (active, listing the feed in their profile, supporting one of its task types, allowlisted for a private feed). `writeDispatch` puts the dispatch `TaskRunner` built (coarsened, without the requester) under the task ID; `closeDispatch` deletes it.

Known limit: a space that already exists keeps the policy it was created with. `setUpIntakes` and `setUpFeedSpace` do not compare it with the configured policy, and `SpaceAuthority` has no way to change it yet, so changing `managingApp` or `publishPolicy` for an existing coordinator needs the space recreated by hand.

The space layout itself (space types, policies, addresses) is protocol and stays in `core/protocol/`.

Tests: `tests/services/space_service/atproto_spaces.test.ts` on the in-memory network; the request intake and feed spaces on a real PDS, with the coordinator's access check, in `tests/coordinator/published_identity.test.ts`. How the coordinator uses the service is tested in `tests/coordinator/runtime/` (`task_runner.test.ts`, `offer_routing.test.ts`).

`watchOfferIntake(onChange)` follows the coordinator's canonical offer inbox using its Gateway,
replaying current offers and forwarding later creates, updates and deletions. It filters unrelated
collections because space access is not collection-specific, and returns the Gateway's unsubscribe
function. `TaskRunner.start()` supplies the callback; its existing `handleOfferChange` validates
offers, checks eligibility and deadlines, stores responses and withdraws deleted offers. There is
no second collector in this service, and no Gateway implementation changes are needed.

The coordinator retries failed offer storage and withdrawals with the delays of ADR-007 while the
change can still matter (ADR-009): until its task stops collecting, and at most
`TasksConfig.maxAnswerWindowMs` after the change arrived. Retries go back through the record and
task queues, recheck deadlines and eligibility, and skip changes that were superseded. An answer
from the same agent for the same task that arrives later takes precedence over an earlier retry,
whatever its record key. Shutdown cancels retry timers. Every failed attempt is reported; the
retry queue is in memory, and after a restart the watch replays the intake.
