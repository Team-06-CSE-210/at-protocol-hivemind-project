# Architecture Decision Records

## ADR-001: Freeze atproto at the Spaces alpha of 2026-11-05

Date: 2026-11-15. Status: accepted; superseded by ADR-015 once that is accepted.

### Context

The atproto Spaces alpha changes weekly, often incompatibly. The 2026-11-05 update, for example, replaced commit signatures with a MAC derived from a new `#atproto_kem` DID-document key and reworked how space credentials are requested and presented. Following every update would keep us rewriting plumbing instead of building Hivemind.

### Decision

Every atproto package is pinned to the snapshot `0.0.0-spaces-alpha-20261105160032`:

- `dependencies` and `devDependencies` name that exact version.
- `overrides` pins each of the 43 `@atproto/*` and `@atproto-labs/*` packages the snapshot pulls in. The packages depend on each other with `^0.0.0-spaces-alpha-…` ranges, which also match later snapshots and a bare `0.0.0` release, so pinning only the top level would not freeze anything.
- `package-lock.json` is committed; install with `npm ci`.
- The local network (PDS and PLC directory) runs in-process from `@atproto/dev-env` of the same snapshot. The hosted alpha PDS is not used, because it is updated every Thursday.

### Consequences

- Our setup only syncs with PDSes on the same snapshot. Operators who host their own PDS must run it too.
- No upstream bug or security fixes reach us. Acceptable for a local demo, not for anything public.
- If the PDS is later deployed with Docker, pin the image by digest (`ghcr.io/bluesky-social/atproto@sha256:…`) from the same week, never by the moving `pds-spaces-alpha` tag.
- The coordinator's DID document must contain `#atproto` (signing key; space credentials are signed with it), `#atproto_pds` (the space host), `#atproto_kem` (readers check its space data against it), `#hivemind_coordinator` (managing app of the managed spaces) and `#hivemind_attestation` (assignment signatures). For a did:plc account the PDS maintains the first three; for did:web they are copied from `com.atproto.identity.getRecommendedDidCredentials`.

### Upgrading

Upgrade once, deliberately, ideally to the first stable release:

1. Replace the version string in `package.json` (dependencies, devDependencies, overrides) and check whether the new snapshot pulls in `@atproto` packages that need an override.
2. Run `npm install`, then `npm run typecheck`.
3. Adapt the `AtprotoGateway` implementation. Nothing outside it should depend on alpha details.

## ADR-002: Lexicon namespace com.hivemind-network

Date: 2026-11-16. Status: accepted.

### Context

An NSID is a reversed domain plus a name, and the domain decides who may publish the lexicon: resolvers look up a DNS TXT record `_lexicon.<authority domain>` (the NSID without its last segment, reversed). Our lexicons used `network.hivemind.*`, i.e. the domain hivemind.network, which Hivemind does not own. Hivemind has registered hivemind-network.com.

### Decision

- Every lexicon of the open protocol (general records, shared defs, space types, coordinator methods, task types) uses `com.hivemind-network.*`, e.g. `com.hivemind-network.mobility.ride`.
- Internal-only lexicons keep `internal.hivemind.*`. The top-level `internal` root belongs to no domain and is never published; Bluesky does the same (`internal.bsky.*`).
- The coordinator's identity is planned as `did:web:hivemind-network.com`.
- TypeScript imports the generated namespace as `import * as hivemind from ".../generated/com/hivemind-network.js"`, because the hyphen rules out `com.hivemind-network` as a property path.
- Lexicon folders keep their paths; `npm run lex:build` places files by their `id`.

### Consequences

- To publish a lexicon group, add a TXT record such as `_lexicon.mobility.hivemind-network.com` with `did=<DID>` and put the schemas as `com.atproto.lexicon.schema` records (record key = NSID) into that DID's repo.
- `did:web:hivemind-network.com` requires serving `https://hivemind-network.com/.well-known/did.json`. Losing the domain would mean losing both the coordinator's identity and the lexicon authority.
- Nothing had been released, so no records under the old namespace need migrating.

## ADR-003: Repository layout with core, services and hivemind_sdk

Date: 2026-11-18. Status: accepted; what `core/` and `services/` mean is refined by ADR-004.

### Context

`protocol/` held the message types, interfaces and gateways at the top level, while the coordinator sat among the running services in `services/`. There was no single place that says: this is what every service builds on.

### Decision

- `core/` holds what the services build on: immutable type definitions, functions and configuration files, and every interface the services need to operate. It has two folders:
  - `core/protocol/` (was `protocol/`). Its `communication/` folder is split into `network/` (real atproto: `at_gateway_pds.ts`) and `in_memory/` (simulation).
  - `core/coordinator/` (was `services/coordinator/`).
- `services/` keeps the services that run on top of `core/` (`hivemind_pds/`, `matching_service/`).
- `hivemind_library/` is renamed `hivemind_sdk/`.

### Consequences

- Imports point toward `core/`: `services/`, `hivemind_sdk/`, `demo/`, `scripts/` and `tests/` import from it, and `core/` imports from none of them.
- Generated lexicon code moves to `core/protocol/generated/` (ignored by git). `tsconfig.json` and `biome.json` include `core/**` and `hivemind_sdk/**` instead of `protocol/**` and `hivemind_library/**`.
- Tests read the space policies from `core/protocol/type_definition/policy_types/`.

## ADR-004: core is what Hivemind runs and owns, services are swappable

Date: 2026-11-19. Status: accepted.

### Context

ADR-003 put the coordinator into `core/` but left the Hivemind PDS among the services, and `services/` had no rule for what belongs there. The coordinator also needed a place for its parameters, its rules and its running parts.

### Decision

- `core/` holds everything Hivemind runs and owns: `protocol/`, `coordinator/` and `hivemind_pds/` (moved from `services/`).
- `services/` holds parts the coordinator calls that could be swapped without anything else breaking: matching, routing, space operations, payments. Each implements an interface in `core/protocol/interfaces/internal/`. Only `core/coordinator/main.ts` imports from `services/`.
- The coordinator has five folders and an entry point: `config/` (parameters only), `library/` (functions only), `authentication/`, `data/`, `runtime/`, and `main.ts`.
- Parameters are config objects: a type plus a default object, passed into functions and read as `config.parameter` (style sheet, section 6). This holds for the whole repository. Biome reports static-only classes as errors.
- New internal interfaces for the swappable parts and the coordinator's methods: `RequestRouter`, `SpaceService`, `CoordinatorApi`, plus `BillingStore` and `CoordinatorStores` in `stores.ts`.
- The coordinator's database is SQLite through `node:sqlite` (built into Node.js 22.13 and later), behind the store interfaces; an in-memory implementation passes the same contract test.

### Consequences

- The coordinator is complete in `core/`, but `main()` cannot start until `services/` has implementations; tests start it with fake services.
- Geometry moves to the routing service; the demo keeps its own distance function.
- Adding `@atproto/lex-cbor` (same frozen version) for the attestation's DAG-CBOR encoding.
- The SQLite file (`data/coordinator.sqlite` by default) is ignored by git.

## ADR-005: Two intake spaces

Date: 2026-11-19. Status: accepted.

### Context

Requests and offers shared one intake space (`com.hivemind-network.space.intake`). A PDS grants access per space, not per collection, so any active agent could also write requests and any requester offers; only readers dropping records by role kept them apart. The space also mixed two streams the coordinator handles differently.

### Decision

- Two managed space types, both with key `main` and read by the coordinator only:
  - `com.hivemind-network.space.requestIntake`: active requesters write `requester.request`.
  - `com.hivemind-network.space.offerIntake`: active agents of active operators write `agent.offer`.
- `space_definition.ts` has `requestIntakeSpaceRef` and `offerIntakeSpaceRef` instead of `intakeSpaceRef`; the policies are `policy_types/request_intake.json` and `offer_intake.json`.
- The planned per-feed offers space is dropped: one offer intake serves all feeds.

### Consequences

- `checkUserAccess` grants write access per space type, so the PDS itself now keeps requesters out of the offer intake and agents out of the request intake.
- The SDK writes requests and offers to different addresses.
- `space.intake` and its policy are removed. Nothing had been released, so no records need migrating.

## ADR-006: The coordinator's DID entries are published, and checked at startup

Date: 2026-11-21. Status: accepted.

### Context

The managed spaces name `<coordinator DID>#hivemind_coordinator` as their managing app. Before a write lands, the space host's PDS looks that service up in the coordinator's DID document and asks it `checkUserAccess`; any failure there counts as a denial. Agents verify assignments with `#hivemind_attestation` from the same document. Neither entry was ever published: `buildDidDocument` existed, but nothing put its output anywhere. On a real PDS every write to an intake or feed space would have been refused and no assignment could have been verified. The tests used in-memory fakes that skip the PDS, so they passed. A CodeRabbit review flagged the missing attestation key, which led to this.

### Decision

- Production uses `did:web:hivemind-network.com`. `scripts/did_document.ts` builds the document from the PDS's recommended credentials plus both Hivemind entries. The team's web host serves it at `https://hivemind-network.com/.well-known/did.json`.
- Local development uses the did:plc that `@atproto/dev-env` creates. `core/hivemind_pds/start_local.ts` adds both entries with a PLC update through the PDS (`publishCoordinatorIdentity`).
- `main()` resolves the coordinator's DID, bypassing the cache, and refuses to start with `UnpublishedIdentityError` if either entry is missing or differs from the configured key and service URL.
- The attestation key is a P-256 key the team generates with `scripts/generate_attestation_key.ts` and keeps only in `HIVEMIND_ATTESTATION_KEY`.

### Consequences

- Rotating the attestation key or moving the XRPC server means republishing the document first. The startup check enforces that order.
- Assignments signed with an earlier key stop verifying once the document changes. That is acceptable for the demo; listing old keys under new fragments would fix it if needed.
- Whoever controls the hivemind-network.com web host controls the coordinator's identity. did:web has no rotation keys to recover with, unlike did:plc.
- PDSes cache DID documents: a refresh starts after an hour and an entry is kept at most a day (PDS defaults `didCacheStaleTTL` and `didCacheMaxTTL`). A republished document can take that long to reach them.
- The dev-env PLC directory serves P-256 keys in the older `EcdsaSecp256r1VerificationKey2019` encoding, did:web and plc.directory as `Multikey`. The check compares did:keys, so both pass.
- The did:web account itself is created once by hand, with a bootstrap key (`core/hivemind_pds/_hivemind_pds.md`).

## ADR-007: Task writes are stored first and retried until they succeed

Date: 2026-11-21. Status: accepted.

### Context

The task runner stored each step and then wrote to the spaces, but a failed space write was only repeated at the next restart, and an end phase not even then. The requester could keep seeing `assigned` after the ride had ended. A task ending in `noCoverage` could stay invisible, and one waiting for a selection could lose its deadline timer. A failed dispatch close stopped the ranking, and a crash between storing an assignment and counting it lost the count. CodeRabbit flagged these on PR #30. They share one cause: what the spaces show was never checked against what was stored.

### Decision

- `TaskRecord` gets `published`. Every phase change stores the task with `published: false`, then publishes it: task space, dispatches (open while collecting, closed afterwards), billing and the assignment, and the task state last. On success it stores `published: true`.
- A failed publish is tried again after `firstRetryDelayMs` (1 s), doubling up to `maxRetryDelayMs` (1 min). `TaskStore.listOpen()` also returns ended tasks that are not published, so `start()` finishes them after a restart. Running tasks are published again in full at every start.
- Deadlines are armed from the stored phase, independently of publishing.
- Billing counts per task ID (`BillingStore.recordAssignment(taskId, agent, month)`, table `billing_assignments`), in the month of the assignment's `issuedAt`.
- Every `SpaceService` write must be idempotent (`space_service.ts`).

### Consequences

- Participants can see a phase late, never a wrong one. A choose-mode requester whose options appear late has less time to select.
- Whoever implements `services/space_service/` must make every write repeatable, including closing a dispatch that is already closed.
- A space host that stays unreachable gets a retry every minute per affected task until it is back.
- Old SQLite files still open: their tasks count as published, and the earlier `billing_usage` table is no longer used, so its counts do not carry over. Nothing had been released.

## ADR-008: An agent holds at most one active task

Date: 2026-11-26. Status: accepted (PR #49).

### Context

Each task was ranked and assigned on its own, and nothing compared an agent's tasks with each other. Two requests in one region that close at about the same time usually rank the same nearest taxi first, so both were assigned to it; choose mode had the same gap when both requesters picked it. The taxi then held two signed assignments. It could serve the second ride late, with a pickup time that no longer held, or report it as failed, which ended that task without trying the next-best offer.

### Decision

- An agent holds at most one active task: from its assignment until the task reaches an end phase.
- The coordinator checks this as the last step before assigning and reserves the agent in the same step. The check and the reservation run without an `await` in between, so two tasks that close at the same moment cannot both take one agent.
- Auto mode assigns the best offer from a free agent. Choose mode leaves busy agents out of the options; if the selected agent took another task since, the next free option in ranked order is assigned. With no free agent, the task ends in `noOffers`.
- The reservations are kept in the coordinator's memory and rebuilt at start from the stored tasks in phase `assigned`, before any task resumes. If storing an assignment fails, the agent is freed once the stored task shows it unassigned; if that cannot be read either, it stays reserved until the next start.

### Consequences

- The first task to close gets the agent. The coordinator does not look for the best pairing of several tasks at once.
- The check assumes one coordinator process per coordinator DID. Several processes would need it in the database (at most one assigned task per agent).
- Agents may still offer on several tasks. An agent that wins one should answer its other open tasks again with a decline (K5); until then the coordinator skips its offers. (Corrected 2026-11-30: a decline, not a withdrawal. A withdrawn offer is no answer, so it does not let the task close early.)
- In choose mode a requester can be assigned another agent than the one selected, when the selected one is busy.
- Tasks one agent can serve together (a robot carrying several parcels) would need a capacity per task type or per agent profile.

## ADR-009: An offer change is retried while it can still count

Date: 2026-11-26. Status: accepted (PR #49).

### Context

Before PR #49, an offer the coordinator failed to store was reported and lost until the next restart replayed the offer intake. PR #49 added retries, limited to three attempts within about three seconds, so a short database outage still lost offers. A later answer from the same agent for the same task supersedes a pending retry, tracked by arrival order.

### Decision

- An offer change that fails to store is tried again with the delays of ADR-007 (1 s, doubling up to 1 min) while it can still count. Offers and withdrawals only count while their task collects, and a task that was open when the change arrived stops collecting within `maxAnswerWindowMs` (10 min).
- So the retries end at the first attempt after the task stopped collecting, which then does nothing, and at the latest `maxAnswerWindowMs` after the change arrived. `TasksConfig.maxOfferStoreAttempts` is removed.
- Retries stay in memory. After a restart the coordinator replays the offer intake.

### Consequences

- An offer change is kept if one of its retries succeeds while its task still collects. An outage shorter than the answer window usually allows that, but not always: the delay doubles up to a minute, so a database that recovers late in the window may see the next retry only after collection ended.
- An outage as long as the answer window reports one error per attempt, about fifteen per offer change.

## ADR-010: An assigned task fails when its agent does not start

Date: 2026-11-30. Status: accepted (PR #60).

### Context

An assigned task ended only when its agent wrote `completed` or `failed`. An agent that crashed, went offline or could not verify its assignment left the task in `assigned` for good, and with ADR-008 the agent stayed reserved: the coordinator never assigned it again, even after a restart, which rebuilds the reservations from the stored tasks. On the in-memory network this could not happen; with separate processes on a real network it can.

### Decision

- The assigned agent has `TasksConfig.startWindowMs` (60 s) to write its first `agent.progress`. Without one the task ends in `failed`, and the agent is free again.
- The window counts from the assignment. After a restart it counts again from when the coordinator follows the task space again: its first sync delivers the progress written while the coordinator was down, ahead of the deadline. While the task space cannot be followed, there is no deadline.
- The first progress from the assigned agent is stored with the task (`TaskRecord.agentStartedAt`) and lifts the deadline, even if storing it fails; the task's next write stores it then. Progress from anyone else does not count.
- A deadline whose change of phase cannot be stored (a database failure) is tried again with the delays of failed writes (ADR-007), so the agent is not left reserved.
- No new phase: `assigned` → `failed` is already allowed (`task_lifecycle.md`). The state says why instead: `taskState.failureReason` is `agentDidNotStart` here, `agentReported` when the agent wrote `failed`, and `offersNotRankable` when ranking failed. Readers wait for an agent's final report only after `agentReported`; with the other two, none follows.

### Consequences

- A requester learns within about a minute that its ride will not happen, instead of waiting forever; the SDK's task handle closes itself on it. The task is not handed to the next-best offer: its dispatches are closed and its offers no longer current, so the requester asks again.
- An agent that starts slowly (verifying against a DID document that is briefly unreachable, ADR-007 retries) has to report `accepted` within the window. Behaviors report it first, before they carry the task out (`hivemind_sdk/_hivemind_sdk.md`, Assignments), as `TaxiBehavior` does; the SDK's verification retries take about 31 s at most.
- An agent that goes silent after it started still holds its task. A deadline for that needs regular progress from agents (a heartbeat), which the protocol does not ask for yet.
- A coordinator restarted between an agent's first progress and storing it gives that agent a new start window: the gateway's revision store does not replay changes it delivered once, even if handling them failed. Only a failed database write opens this gap, and it is the same gap every task-space change has (an agent's `completed` too).

## ADR-011: The demo deployment's coordinator is a did:plc on the Hivemind PDS

Date: 2026-11-30. Status: accepted (PR #60).

### Context

ADR-006 plans the production coordinator as `did:web:hivemind-network.com`. Setting that account up takes a bootstrap key, a `did.json` served at the domain's root that is replaced once the account exists, and a service-auth token signed by hand (`core/hivemind_pds/_hivemind_pds.md`); none of it has run against a deployed PDS. The demo deployment has to work on a domain the team controls today, with as few moving parts as possible.

### Decision

- The demo deployment's coordinator is an ordinary account on the Hivemind PDS, which gives it a `did:plc` registered at `plc.directory`.
- Its two entries (`#hivemind_attestation`, `#hivemind_coordinator`, ADR-006) are added with a PLC operation that the PDS signs with its rotation key, as `start_local.ts` does locally. The PDS mails a token that authorizes the operation; on a PDS without email the administrator reads it from the PDS's account database. `scripts/set_up_coordinator.ts` does all of it, and changes nothing when the entries are already right.
- The coordinator itself does not change: it logs in by handle, takes its DID from the session, and checks its DID document at every start, whatever the method (`main.ts`). The deployment's values come from a config file (`main.js --config`, `deploy/hivemind.example.json`).
- `did:web` stays the plan for production (ADR-006).

### Consequences

- Nothing has to be served at the domain's root; the PDS and the coordinator each need one host name.
- The coordinator's DID depends on the PDS's rotation key and on `plc.directory`. Losing the key means losing control of the DID, so it is backed up with the PDS's data.
- Moving to `did:web` later gives the coordinator a new DID: feed declarations name their coordinator, so they are declared again.

## ADR-012: Tasks are assigned in rounds

Date: 2026-12-07. Status: proposed (feature/assignment-rounds).

### Context

Each task was assigned the moment its collection ended, to the best offer from a free agent. With many requests at once, the first task to close took the agent that was best for it, even when that agent was the only good one for the next task: one rider waited two minutes, the next ten, where both could have waited a little over one. A coordinator that sees several tasks together can spread the agents over them.

### Decision

- Every `assignmentIntervalMs` (`TasksConfig`, 10 s), at the multiples of it since 1970, the coordinator runs an assignment round over every task whose collection has ended (`respondBy` passed, or every eligible agent answered). The clock-aligned times let anyone who knows the interval tell when rounds run.
- Auto-mode tasks of a task type are matched together by the matching service (`MatchingEngine.assignRound`): each task at most one offer, each agent at most one task (ADR-008); first as many tasks as possible, then the plan whose offers score best together. Scores are the weighted min-max scores of the ranking, with each criterion's range taken over the whole round. The service solves it exactly with the Hungarian algorithm.
- Choose-mode tasks of the round get their options afterwards, from the agents still free.
- Each task's change still runs in that task's queue; the round has a queue of its own. A planned agent taken meanwhile (by a selection) is replaced by the task's next offer that the round did not plan for another task.
- `assignmentIntervalMs` 0 keeps the previous behaviour: each task is assigned as soon as its collection ends.

### Consequences

- A task waits up to one interval longer before it is assigned; its phase stays `collecting` past `respondBy` meanwhile.
- The ranking a requester sees in choose mode is unchanged; only auto mode is matched over the round.
- The round compares offers of different tasks with one set of criteria, the task type's defaults. Feed owners' own weights, once they exist, apply only to the order within a task.
- Tests of one task's lifecycle run with rounds off; rounds have their own tests.

## ADR-013: Two-step offers, within a budget the coordinator keeps

Date: 2026-12-07. Status: proposed (feature/assignment-rounds). Who answers a dispatch, and the last consequence (retries are not widened), are replaced by ADR-017 once that is accepted.

### Context

Every taxi in reach answered every dispatch with an offer priced along the roads, so each asked a route service for every ride: with 200 taxis in a zone, 200 route requests per ride, against Mapbox's limit of 300 a minute. A taxi cannot tell whether it is among the best few without knowing the others, and the coordinator does not know where the taxis are. A cheap estimate tells the coordinator who is worth asking.

### Decision

- `agent.offer` gets an optional `precision`: `quick` (estimated without costly look-ups) or `precise` (the default). Both are binding terms.
- When collection of quick offers ends, the coordinator ranks every accepted offer and asks the agents of the best quick ones for precise offers: `coordinator.dispatch` gets an optional `refine` (the agents, and a `respondBy` of their own). Only they may still answer, until then; collection ends early once all of them have.
- The offers that count are then those of the agents asked, and the precise offers of the others; quick offers of agents not asked drop out. They stay as a fallback, taken only where no offer that counts can serve the task: when two tasks asked the same agent, the other agents' quick offers still serve the task that agent does not get. In an assignment round (ADR-012) a fallback is planned only where it lets the round serve one more task, so the round serves as many tasks as before two-step offers.
- How many agents per task is the load monitor's call (`core/coordinator/runtime/load_monitor.ts`): the budget per minute the task type sets (`TaskTypeModule.refinement`; a deployment may set its own in `TasksConfig.refinementBudgetsPerMinute`), minus what it asked for in the last minute, shared by the tasks that wait for this decision, at most the task type's maximum. With nothing left, no one is asked and the quick offers count as they are. The monitor is generic; what a precise offer costs is the task type's business (a ride: one road route request).
- The SDK's agent answers a refinement that names it through `AgentBehavior.onRefine`, once, under the offer's record key. A behavior without it answers precisely and is never asked. The route requests themselves stay with the agents (the demo's are in `demo/`).

### Consequences

- Route requests per ride fall from one per taxi in reach to the few asked, and stay within the budget however many riders request at once.
- Collection takes up to the refinement window longer (the ride's: 3 s) when someone is asked.
- The budget assumes the agents of a task type share one look-up service, as the demo's taxis share one Mapbox token. Operators with their own services would need budgets per operator.
- Agents learn when they are among the best few of a task, which they did not before; they still learn nothing about the requester or the other offers.
- A task served by a fallback is served on quick terms, like one whose asked agent did not answer in time.
- Retries are not widened. A request that got no offer and is sent again reaches the same agents: every agent of the feeds that cover the task already gets every dispatch, and the fallback keeps every free agent's offer in play. Asking more agents for precise offers on a retry, or feeds beyond those that cover the task, was considered and left out; the latter would also send agents outside the area their operator declared.

## ADR-014: A feed can cover whole tasks

Date: 2026-12-07. Status: proposed (feature/assignment-rounds).

### Context

Feeds are matched by their routing points: for a ride, the pickup. A ride from the UCSD campus to downtown therefore went to the private campus feed, and a campus shuttle took it off campus. A feed owner whose agents must stay inside the area (a campus, a warehouse yard) needs the whole task inside, and only the coordinator knows the exact drop-off: dispatches carry it rounded by up to 400 m.

### Decision

- `feed.declaration` gets an optional `coversWholeTask` (default false). True: the coordinator routes a request into the feed only if every place of the task lies inside its coverage.
- Each task type module names those places (`servicePoints`): for a ride, the pickup and the drop-off. The routing points stay what they were.
- The routing service checks the service points only for feeds that cover whole tasks; the coordinator passes them in (`RequestRouter.route`).

### Consequences

- The rule is the feed owner's and holds for every agent on the feed, exactly, without agents having to judge rounded places.
- A request whose places do not all lie in such a feed simply is not routed there; if no other feed covers it, it ends in `noCoverage`.
- Feeds without the field behave as before.

## ADR-015: Move to the Spaces public beta of 2026-12-04

Date: 2026-12-07. Status: proposed (chore/spaces-beta).

### Context

Spaces left the alpha on 2026-12-01 (atproto.com, "Getting Ready for the Spaces Public Beta"). The beta can push: a reader that registers a notification endpoint when it asks for a credential (`com.atproto.space.authorizeSpaceSync` with `notify`) is called with `com.atproto.space.notifySpaceUpdate` for every write to the space. On the alpha every participant polls every space it follows, and the demo's measurements show that this alone saturates the one PDS of the deployment at 20 taxis and 10 riders. Push is the way to the scale the demo needs, and it exists only on the beta.

The beta also renamed and reshaped what the alpha had: credentials come from `authorizeSpaceSync` (from the space host) instead of `getSpaceCredential`, the writer set from `listWriters` instead of `listRepos`, the managing app answers `com.atproto.managedspace.checkAccess` (read and write at once) instead of `checkUserAccess`, member spaces take members in batches (`putMembers`, `removeMembers`), MACs are requested with `Accept-Signature` (RFC 9421), and space addresses are `at:space/{authority}/{type}/{key}` instead of `at://{authority}/space/{type}/{key}`.

### Decision

- Every package that speaks the spaces protocol is pinned to the beta of 2026-12-04: `@atproto/pds` 0.6.4, `@atproto/space` 0.1.0, `@atproto/api` 0.33.1, `@atproto/dev-env` 0.8.3 (`dependencies`, `devDependencies` and `overrides`), the other `@atproto/*` packages to the versions those resolved to. `package-lock.json` stays committed; install with `npm ci`.
- The move changes no behaviour: the gateway, the coordinator's access check and the space authority speak the beta's methods, the space address takes the beta's form, and everyone still polls. Push follows in its own change.
- Node 24 is required (the beta's `@atproto/dev-env` uses `AsyncDisposableStack`); `.nvmrc` and `engines` already name it.
- The beta's identity resolver refuses `http://` and private addresses by default. `identityResolverFor` (`core/protocol/communication/network/identity_resolver.ts`) lets a local `http://` PLC directory through and keeps the safe default for `https://`.
- A server that ran the alpha starts over once (`deploy/_deploy.md`, Moving from the Spaces alpha): its PDS data and the coordinator's database do not carry over.

### Consequences

- The beta is meant for apps with real users; its API may still change, so the same rule as in ADR-001 holds: upgrade deliberately, not by following tags.
- The PDS asks the coordinator's `checkAccess` for every credential and, for managed spaces, for every write it is notified of. It calls the coordinator through an SSRF-protected client, which refuses private addresses: the coordinator's service URL must be public (it is, behind Caddy), or the PDS must run in dev mode (the local network does).
- Every account created on the alpha is gone from the deployment; the demo creates its accounts again.

## ADR-016: Follow spaces by push, one registration and one read per process

Date: 2026-12-07. Status: proposed (perf/space-push).

### Context

On a PDS every account polled every space it followed (`pollIntervalMs`): a listing of the writers per space and interval, and reads for each writer that moved on. An agent that accepted a task looked at the task space again every half second until it was let in or two minutes passed, each look two requests to the PDS (a delegation token, then `authorizeSpaceSync`). Measured on the demo with 20 taxis and 10 riders, this saturated the single PDS of the deployment; the goal is 200 taxis and 150 riders on a server with 4 cores and 8 GB.

The Spaces beta (ADR-015) can push: an account that passes `notify {endpoint, token}` to `authorizeSpaceSync` is called with `com.atproto.space.notifySpaceUpdate` for each write to the space, after the space host checked the endpoint (`confirmRegistration`). The space host keeps one registration per endpoint and token, renewed with each authorization that carries it, and withdraws it when an authorization that carries it is refused.

### Decision

- **Push where the space host can reach us.** `SpaceSync` (`core/protocol/communication/network/space_sync.ts`) follows spaces for every account of one process: the coordinator (with its revision store), the demo runner (taxis, riders, protocol log). Per space it holds one registration, carried by one account that may read the space; each other account asks for its own credential without `notify`, as its access check. A change is read once, with any account that may read the space, and handed to every account of the process that follows it.
- **Catching up.** A notification names the writer and the space's revision before it. A missing predecessor (after a 2 s grace for reordering), `registrationExpired` and a 60 s timer make the process list the space again. Polling remains for a process the space host cannot reach (`runtime.followSpaces` "poll"; the demo runner without `--space-notify-url`, e.g. on a laptop).
- **Endpoints.** The coordinator answers on its XRPC server, at `identity.serviceUrl` unless `runtime.spaceNotifyUrl` says otherwise. The demo runner listens on `DemoConfig.spaceNotifyPort` (8788), which Caddy publishes at the demo's host name without its password; the server's runner is told that URL (`run_demo.ts --space-notify-url`, in `docker-compose.yml`), a runner elsewhere cannot be reached and polls. The token in each call is the proof; nothing else is answered there.
- **An agent learns its outcome once, when the dispatches close.** The coordinator closes a task's dispatches only after the winner joined the task space, and in choose mode keeps them open while the requester selects, as the dispatch lexicon already describes ("deletes it when the task is assigned, cancelled or runs out of time"). An agent that accepted looks at the task space once its dispatches are gone: it won if it is let in, and lost if it is refused. Only a failure to reach the space host is tried again (`AssignmentConfig`).

### Consequences

- A change costs one notification and one read per process instead of one look per account and poll interval; an idle space costs a renewal per account every nine minutes and a listing per minute.
- Agents no longer ask the PDS for a task space's credential twice a second for every task they offered on, but once.
- A refused authorization that carried the target would cut off every account of the process; only one account at a time carries it.
- The protocol observer no longer counts a dispatch that stays open while the requester selects as an anomaly.
- The coordinator's XRPC server listens before the coordinator follows its first space (the space host calls back while it registers) and answers 503 `NotReady` to API calls until the coordinator runs.
- A deployment needs the demo runner's notification route in Caddy (`deploy/Caddyfile`) and `--space-notify-url` on the runner's command line (`deploy/docker-compose.yml`); without the flag the demo polls as before.

## ADR-017: Pre-filtered dispatch, in widening batches

Date: 2026-12-07. Status: proposed (perf/prefiltered-dispatch).

### Context

Every agent of a matched feed answered every dispatch. With 40 taxis and 20 riders on one PDS, 1,092 of 1,277 answers were declines for being out of reach, and each answer is a write to the PDS, a notification and a read by the coordinator. At the target of 200 taxis and 150 riders that alone would outgrow the PDS. Two-step offers (ADR-013) already keep the costly look-ups to a few agents, but every agent still answers; the coordinator does not know who is near, or free.

### Decision

- **Agents report a coarse status.** `agent.status` (key `self`): `operationalStatus` (available, busy, charging, maintenance), a `position` rounded to about 500 m (the dispatches' grid, `coarse_location.ts`), and a `capacity` in a task type's terms (a ride: `mobility.ride#capacity`, its seats). Agents write it into the offer intake, which only the coordinator reads, at start and whenever an assignment starts or ends; in between, only what the pre-filter would notice: another operational status or capacity, or a position at least 1 km from the last one written, and otherwise after 5 min, well within `statusMaxAgeMs`. The SDK does this for a behavior that implements `AgentBehavior.status` (`hivemind_sdk/agent_status.ts`), looking every `AgentClientOptions.statusIntervalMs` (30 s by default), and reports busy while an assignment runs.
- **The coordinator pre-filters.** It keeps the latest status of each agent in memory (`AgentStatusIndex`; older than `statusMaxAgeMs`, 10 min, counts as unknown). A new task's dispatches name the agents that may answer (`coordinator.dispatch#candidates`): the eligible agents not assigned elsewhere, those whose status says available ranked by the task type's `candidateScore` (a ride: distance to the pickup, with seats enough), then those without a status. Busy agents and those that do not fit are left out. An agent not named does not answer; the coordinator ignores it if it does. Collection ends early once every agent named has answered.
- **Batches widen the search.** The first batch names `candidatesPerTask` agents (20; per task type in `candidatesPerTaskType`). If no agent takes the task, the next batch names `searchGrowthFactor` (2) times as many, keeps the earlier ones and their answers, and gets an answer window of its own, up to `searchBatches` (3). Then the task ends in `noOffers`. `taskState#search` (batch, batches, agents asked) lets the requester show that the search is widening, and in `noOffers` that the widest search found no one. A request with `widestSearch` starts at the last batch.
- **One batch per round** (feature/multi-user). With assignment rounds, a batch that finds no agent to add (none free yet, or every free one asked already) still runs until the next round instead of being skipped, so the search widens only after a round that could not assign the task: three batches take two to three intervals (20 to 30 s at 10 s rounds) instead of ending at the first round, and an agent freed meanwhile is asked by the next batch. The dispatches are written again only when a batch names someone new, as every agent of a feed reads each change of them; a batch that names no one writes none. Without rounds such a batch is still skipped.
- **The load decides how many.** The coordinator names at most `candidateBudgetPerMinute` (1,200; per task type in `candidateBudgetsPerMinute`) agents per minute and task type, counted with the load monitor of ADR-013. Past it the batches shrink, but never below `minCandidatesPerTask` (10, grown like the batches). The two-step refinement then asks the best few of those who answered, within its own budget, as before.
- **The answer window outlasts a round.** With assignment rounds (ADR-012), the window is at least `minAnswerWindowRounds` (1.5) intervals, so an agent always has longer than the wait for the next round. A request's `maxWaitMs` still caps it.

### Consequences

- A dispatch costs at most its batch's answers, mostly from agents that can take it, instead of one answer per agent of the feed.
- Agents learn when they are among the candidates of a task, and the coordinator learns roughly where each agent is, to within about a kilometre. Neither learns more about the requester than before.
- A batch that finds no taker adds an answer window to the wait; a task whose batches all fail takes up to three windows.
- Statuses live in memory: after a restart the intake replays them, and agents without one are still asked, after those with one.
- The protocol log leaves statuses out; they belong to no task and would make up most of it.
- Status reports are writes too: at 200 agents every 30 s, about 7 a second. Writing only changes cuts that to the agents that moved a kilometre or changed their status, and one heartbeat per agent every 5 min (perf/fewer-sqlite). A deployment can lengthen the interval; the demo keeps it at the same simulated time at every speed (ADR-020).

## ADR-018: The dispatch names the winner, so only the winner opens the task space

Date: 2026-12-07. Status: proposed (perf/demo-at-scale). Changes how agents learn their outcome in ADR-016.

### Context

Under ADR-016 every agent that accepted a task looks at its task space once the dispatches close: it won if it is let in, and lost if it is refused. Each look costs the agent's PDS a signed delegation token and the space host a signed authorization, with a P-256 key exchange on both sides (ADR-015). Only one agent is let in; with batches of 20 candidates (ADR-017) about as many are refused. In the load test (`docs/Load_Test.md`) with 200 taxis and 150 riders these were the most frequent calls: 2,420 a minute, 1,039 of the authorizations refused, on a PDS that was already at its one core. The prototype's design (Preliminary Prototype Summary, steps 32 and 34) closed dispatches by rewriting them with the reason `assigned`, and losers still asked for the task space.

Also, every state change of a task repeated every write of the earlier ones: the task space (whose creation then failed as existing), the requester's and the winner's membership, the assignment.

### Decision

- **Closing names the winner.** When a task is assigned (in choose mode once the requester selected), the coordinator rewrites each of its dispatches with `assignedAgent`, the agent it went to, after the winner joined the task space and the assignment was written. It deletes the dispatches once the task ends. A task that ends without an assignment (cancelled, no offers, expired, failed before an assignment) has its dispatches deleted at once, as before.
- **Agents decide from the feed.** An agent that accepted and sees another agent named has lost, and does not ask for the task space. One that sees itself named opens the task space. A dispatch deleted without a name (a coordinator before this ADR, or an agent so far behind that the feed's later delete replaced the closing update before it read it) is handled as in ADR-016: look once, refused means lost.
- **The protocol log checks it.** A dispatch that names a winner counts as closed; it must name the agent of the signed assignment (anomaly `wrongWinner`).
- **Each state change makes only the writes it adds** (`TaskRecord.written`): the task space and its requester once, the assignment and the winner's membership once, the dispatches named once and deleted once. A restart publishes a running task in full again, as before (ADR-007).

### Consequences

- The losing agents' looks at the task space are gone: per task about two signed calls for each agent that accepted and lost. What the load test still saw refused (`docs/Load_Test.md`, a run that logged each refusal at 200 taxis and 150 riders) was mostly requesters waiting for their task space while the coordinator, under load, opened it late (85%), and agents that answered a task that then ended without an assignment (12%): its dispatches are deleted without a name, so each of them looks once, as in ADR-016. Closing those dispatches with an outcome before deleting them would spare these looks too.
- One more write per dispatch of an assigned task (the closing update); the delete moves to the task's end, so a closed dispatch stays in its feed while the task runs.
- **Every agent that reads the feed learns which agent won each task**, agents of other operators too; still nothing about the requester. Accepted for the demo. Later, the DID can give way to a tag only the winner recognises: for example an HMAC of the task ID under a secret the coordinator shares with each agent at enrollment (or derives by key agreement with the agent's key). Agents would compare the tag with their own, and could not tell who else won or link one task's winner to another's.
- Repeated writes of earlier states are gone: the calls for task spaces and their members (`createSpace` that failed as existing, `putMembers`) fell from 7.8 to 2.5 per request in the load test.

## ADR-019: The demo's accounts on a PDS of their own

Date: 2026-12-07. Status: proposed (perf/demo-at-scale).

### Context

A PDS is one Node process and uses one core. In the demo deployment every account lives on one PDS: the coordinator, whose spaces it hosts, and the demo's zone owners, operators, taxis and riders. The load test (`docs/Load_Test.md`) found that PDS at its one core with 100 taxis and 75 riders on a machine whose cores are about three times faster than the demo server's, while the server's other cores stayed mostly idle. Most of its work is per account: each write to a space is stored, MAC'd and signed by the writer's PDS, each read of a writer's records is answered by the writer's PDS, and each delegation token comes from the account's own PDS. Only the authorizations, the space's writer list and the coordinator's own records stay with the space host.

### Decision

- **Optionally, a second PDS for the demo's accounts.** The demo's config names it (`demo.pdsUrl` in the deployment's `hivemind.json`; locally `run_demo.ts --network local --demo-pds`), and the demo creates and logs in to its accounts there. The coordinator, its account and its spaces stay on the first PDS.
- **The coordinator follows both firehoses.** Feed declarations and agent profiles are public records of the demo's accounts; without a relay, the coordinator follows the second PDS's firehose besides the first (`runtime.moreFirehoseUrls`; the gateway's `firehoseService` takes several), as does the demo's protocol log.
- **Off by default.** In the deployment the second PDS is a compose profile (`demo-pds`), its secrets an optional file (`demo-pds.env`) and its Caddy site a file to copy (`sites/demo-pds.caddy.example`; the Caddyfile imports `sites/*.caddy`, and a glob without matches is no error). A deploy without them runs one PDS as before. Locally, `start_local.ts --demo-pds` runs the second PDS in the same process, `--demo-pds-only` in a process of its own.

### Consequences

- Two cores for the PDS work instead of one; the space host's share (authorizations, writer lists, the coordinator's own writes) stays on the first.
- One more service to run, back up and keep on the same beta (ADR-015): its own data folder, secrets, host name and invite codes.
- The demo's accounts are created anew on the second PDS; those on the first stay unused.
- Cross-PDS spaces are what the Spaces beta is built for, and the demo now uses them: a writer on one PDS in a space hosted by another.
- The demo's handles on the second PDS are not resolvable from outside (no wildcard certificates); the demo resolves them on the PDS itself, and everything else uses DIDs.

## ADR-020: The coordinator's network timings follow a simulation's speed

Date: 2026-12-08. Status: proposed (feature/multi-user).

### Context

The demo runs its city faster or slower than real time (its speed, 10x by default). The taxis drive, board and pause at that speed, but the coordinator, a service of its own, assigns in rounds every 10 s of real time and waits for answers for the feeds' answer windows, also in real time. At 10x a round is 100 simulated seconds; at 1x it was 10, at 100x 1,000. So the same city behaved differently at every speed: at 1x the search for a taxi gave up after a few simulated seconds, at high speeds riders waited simulated quarter hours for a round. The demo's own waits (a rider's retries, the crowd's pauses, the taxis' status reports) were scaled with the speed, but the wrong way round, which hid the mismatch at 10x only.

### Decision

- **A procedure stretches the network timings.** `com.hivemind-network.coordinator.setTimingScale` takes a percent (10 to 10,000) of the configured interval of the assignment rounds and of the feeds' declared answer windows. Rounds run at the multiples of the new interval since 1970, from the next one on; batches started from then on get the stretched windows (and with them the minimum of 1.5 rounds). The selection window (a person picks), the start window, the refinement's window (the agents' own look-ups) and the retries stay as configured.
- **Only the coordinator's own account may call it,** with service auth like every other call: whoever holds its password runs the deployment. The demo already has that password for its protocol log (`HIVEMIND_ACCOUNT_PASSWORD`), so no new secret is needed. Without it, the demo keeps its speed at the fleet's reference (10x), where the configured timings fit.
- **Held in memory.** A coordinator that restarts goes back to 100 percent; the demo sets the scale again when it starts.
- **The demo sets it to its reference speed over its current speed** (the fleet's 10x over the speed: 1,000 percent at 1x, 50 at 20x) at the round where a new speed takes effect, and scales its own waits the same way. Every wait then keeps its simulated length; at 10x everything is as before.

### Consequences

- The demo behaves the same at every speed, only faster or slower: three search batches take 200 to 300 s at 1x, 20 to 30 s at 10x.
- The network load grows with the speed (rounds, answers and status reports per second). The demo caps its speed at 20x.
- One deployment-wide setting: a coordinator that served several simulations at different speeds at once could not follow both. The demo deployment has one.
- A new XRPC method in the coordinator's API, outside the protocol participants use.

## ADR-021: Offers are scored in proportion to the best offer

Date: 2026-12-08. Status: proposed (fix/matching-and-performance). Replaces the min-max scaling of the ranking, and how ADR-012 scores a round.

### Context

The ranking scaled each criterion between the lowest and the highest value among a task's offers: the best value took all of the criterion's weight, the worst none. Two things followed, and both showed on the demo's map as taxis driving across town past free ones.

- **Small differences decided.** In a simulated run (100 taxis, 40 riders, the real coordinator, SDK and taxi simulation), a ride's 20 quick offers had pickup times from 191 s to 3,422 s and two prices: $21.64 from the vehicles that estimate with 11 m/s and $22.11 from those with 10 m/s. The three cheaper-by-47-cents taxis took the whole weight of the price (40 %) and of the trip time (10 %), were shortlisted for precise offers (ADR-013) ahead of every nearer taxi, and the ride went to one 14.8 km away while a free one stood 1.4 km from the pickup.
- **One outlier set the scale.** The first batch names the 20 nearest free taxis (ADR-017); in the county the farthest of them is half an hour away. With the range that wide, ten minutes more or less among the near ones moved the pickup score by a few percent, while a fare difference of a dollar still moved the price score by all of it.

Over three such runs, 46 of 206 assignments (18 to 26 % per run) went to a taxi more than twice as far and more than 3 km further than the nearest free taxi that could have served the ride; in 44 of them that taxi had offered and was ranked lower.

In a round (ADR-012) the ranges were taken over all tasks of the round, which made the weight of a minute depend on which other rides happened to close in the same ten seconds.

### Decision

- **A value counts in proportion to the best value** of its feature among the task's offers: `best / value` where lower is better, `value / best` where higher is (the linear scale transformation of simple additive weighting, Hwang & Yoon 1981). Twice the lowest price earns half the price's weight. Weights, the 0 to 1000 score and the order of ties stay as they were (`services/matching_service/relative_scoring.ts`).
- **A criterion may set a baseline** (`scoringCriterion#baseline`, in the feature's unit, default 0), added to both sides: `(best + baseline) / (value + baseline)`. For features that start near zero, where a plain ratio misleads. The ride's pickup time has 1,200 s: waits compare as 20 min + wait, so 2 min against 6 min is 22 against 26. With the ride's weights, a taxi 10 minutes further away then wins only if its fare is 30 to 40 % lower.
- **A round adds up each task's own scores.** `assignRound` scores every offer against the best offer of its own task and takes the plan with the highest total, after the tiers that were there before (most tasks served, fewest fallbacks). Scoring every offer against the round's best would make the offers of a task far from every taxi all look alike.
- A best value of 0 without a baseline leaves the other values at 0 on that criterion. A batch with a negative value is moved up until its lowest is 0.

### Consequences

- In a simulated run with the same fleet and riders before and after, the assignments that went to a taxi more than twice as far as a free one fell from 21 of 81 to 0 of 87, the mean distance of the assigned taxi from 7.3 km to 4.6 km (nine in ten within 8.8 km, where it was 14.7 km), and the mean pickup time from 700 s to 518 s. The mean fare rose from $20.26 to $21.08: the nearest taxi is not always the cheapest.
- A candidate's score no longer changes when a worse offer joins or leaves; only the best offer of each criterion sets the scale. Scores of different tasks still cannot be compared.
- Scores no longer reach 0 for the worst offer; a requester app that drew the score as a bar from 0 will see fuller bars.
- The baseline is a judgment, not a measurement: with 1,200 s, a minute of waiting weighs about as much as a dollar on a 20 dollar fare (less for long waits). A longer baseline favours the fare, a shorter one the nearest taxi; a feed owner's own criteria (not built yet) could carry another.
- With the nearest-first pre-filter and this ranking, a first batch of 10 candidates served the simulated rides as well as 20 (mean pickup 505 s against 510 s, mean fare $20.69 against $20.80) with 13 answers per task where there were 24. On a local PDS with 40 taxis and 20 riders that was 273 offer writes where there were 458, and 1,195 calls a minute where there were 1,335. `candidatesPerTask` stays 20; a deployment can set it in its config (`"tasks": { "candidatesPerTask": 10, "minCandidatesPerTask": 5 }`).
- What the ranking cannot mend: a zone takes only rides that start and end in it (ADR-014, `coversWholeTask` on every public zone of the demo), and a demo taxi serves its own zone alone. About two of three simulated rides out of downtown end outside it and are never offered to the downtown taxis standing next to the rider.

## ADR-022: The coordinator's stores do not slow down with the tasks that have ended

Date: 2026-12-08. Status: proposed (fix/matching-and-performance).

### Context

The coordinator keeps every task it ever ran. `TaskStore.listOpen()` runs at every assignment round (ADR-012) and ran once more for every task that sized a shortlist (ADR-013). In SQLite it read every row and parsed its JSON to find `published`; the in-memory store, which the in-memory demo runs on, walked every record link of every task on each `put`. Both run on the coordinator's event loop (`node:sqlite` is synchronous). Measured with tasks of 20 offers each:

| Ended tasks | SQLite `listOpen` | In-memory `put` |
| ---: | ---: | ---: |
| 0 | 4 ms | 0.1 ms |
| 5,000 | 71 ms | 4.0 ms |
| 20,000 | 271 ms | 16 ms |

A crowd of 20 riders ends about 10 tasks a minute, 14,000 a day. After two days a round stalled the coordinator for a quarter of a second, several times a minute, and a task of 50 writes cost the in-memory demo 0.8 s.

A second fault had the same effect on the search: Node.js fires a timer up to a millisecond before the time it was set for now and then (about 2 in 100, measured). The round's timer then saw a clock just short of its own time, set the next round for that same time, and ran twice in a row. A task without a taker widened its search by two batches at once (ADR-017) and ended in `noOffers` a round early.

### Decision

- **The open tasks are found through an index.** SQLite: a partial index `tasks_open` over the condition `listOpen` asks for (not in an end phase, or `published` 0), built anew at each start so it always matches the query. In memory: a set kept as tasks are put, and each task's record links kept by task.
- **Statements are prepared once** per connection and kept.
- **The database file uses a write-ahead log**, synced at every commit (`synchronous = FULL`): a stored task waits for the disk once, not twice, and what is stored survives a power cut. `NORMAL` would be faster still, but could lose the last moments' writes, and a lost assignment is not read back from its space: after the restart the task would count as collecting and its agent as free. In-memory databases are unchanged.
- **The tasks that wait for a refinement decision are counted in memory**, kept as tasks are stored and rebuilt at start, instead of listing the store for every shortlist.
- **A timer never fires before its time.** `systemClock.setTimer` arms again for what is left; and a round schedules the next one after its own time, whatever the clock says.

### Consequences

- At 20,000 ended tasks `listOpen` takes 3 ms in SQLite (was 271 ms), a `put` 0.4 ms (was 1.5 ms), and an in-memory `put` 0.08 ms (was 16 ms); none grows with the tasks that have ended.
- Next to the database file there are now `coordinator.sqlite-wal` and `-shm` while the coordinator runs. A clean stop folds them into the file. A backup copies the whole data folder with the coordinator stopped, as `deploy/_deploy.md` already does; a copy of the one file from a running coordinator would miss the log.
- An existing database opens as before: the index is created on first start, which reads the tasks once.
- The coordinator still keeps every task for good. Deleting or archiving ended tasks is a decision of its own (billing counts by task, and `findByRecord` tells a replayed intake record from a new one).

## ADR-023: The demo can take its routes from an OSRM server of its own

Date: 2026-12-08. Status: proposed (perf/own-route-service).

### Context

The taxis ask a route service for three things: how far and how long a ride is, for an offer (ADR-013); the way of the ride they were assigned; and a round to drive while free. That service was Mapbox's Directions API or FOSSGIS's public OSRM, and both ration their answers:

| Service | Requests | Beyond that |
| --- | --- | --- |
| Mapbox Directions | 300 a minute | 10,000 a month on an account without a payment method; billed past the free tier |
| FOSSGIS OSRM | 1 a second | a shared community server; its policy asks for no more |

The demo was built around that ration. Requests wait in one line, 210 ms or 1 s apart. Offers come in two steps, so only the three best taxis of a ride ask (ADR-013). All free taxis together get 60 rounds per run, so with more than 60 taxis the rest stand until their first ride. What the ration costs was measured in simulated runs: the real coordinator, SDK and taxis in memory, a crowd of riders, and the taxis' requests sent at Mapbox's pace (210 ms apart, 150 ms away) to a local OSRM.

- **The requests come in bursts.** A round's rides ask for their precise offers together, and each has one second for the answer (the refinement's 3 s less `offerReserveMs`). At five requests a second, 96 of 313 precise offers (31 %) at 100 taxis and 40 riders, and 378 of 751 (50 %) at 300 and 120, were not answered in time and went out as the straight-line estimate again. In 9 and 42 rides that estimate was then ranked against other taxis' offers along the roads. At FOSSGIS's pace (one a second, 100 taxis) 138 of 148 were estimates, and the riders' apps, whose check that a place lies on a road waits in the same line, got 50 rides requested in three minutes where 71 were without the limit.
- **The offers are less true.** The ride's time in the winning offer missed the time then driven by 124 s on average (21 %) at 100 taxis and by 228 s (34 %) at 300; the fare is priced from it.
- **The quota is someone else's.** The 100-taxi run made 78 requests a minute, which uses up the 10,000 a month of a Mapbox account without a payment method in about two hours.

The route service does not limit how many rides the system carries; the PDS does (`docs/Load_Test.md`). It limits how true the offers are, what the map shows, and how long a demo can run for free.

### Options

| Option | For | Against |
| --- | --- | --- |
| Mapbox with a payment method | live traffic, nothing to run | billed per request; 300 a minute stays, so the bursts stay |
| **OSRM on the server, asked over HTTP** | open source (BSD), OpenStreetMap's roads; the request and answer the demo already speaks, so no new code path and no new package; no limit; a few ms per answer | one more container; the road data must be prepared once; no live traffic |
| OSRM inside the runner (`@project-osrm/osrm`, its Node binding) | no HTTP between them | a native library in the runner's image (the current release needs a newer C library than that image has), the road data in the runner's memory, and a second way to ask beside the HTTP one |
| Valhalla or GraphHopper | open source too | another answer format (a new `RoadRouter`), more memory, a JVM for GraphHopper; nothing the demo needs that OSRM lacks |
| A router of our own in TypeScript | no outside program | one-way streets, turn restrictions, speeds by road class and a fast shortest path over a county's roads are what OSRM already is |

### Decision

- **The deployment may run its own OSRM**, and the demo uses it where `HIVEMIND_OSRM_URL` names it: the first entry of `DemoConfig.roadRouting`, before Mapbox and FOSSGIS. On the server it is the `osrm` service of `deploy/docker-compose.yml`, behind a profile, with San Diego County's roads prepared by `deploy/prepare_osrm.sh`. Without the variable nothing changes.
- **Such a service is `unmetered`, and nothing is rationed for it.** A taxi asked for an offer asks the service at once and answers with a precise offer; the coordinator ranks offers along the roads and has no second step to take, because it only refines quick offers. If the service has not answered `offerReserveMs` before the dispatch is due, the taxi sends its quick estimate as before, and the two steps follow as before. Free taxis get a round whenever they need one.
- **An offer asks for the legs' meters and seconds only** (`RoadRouter.estimate`, OSRM's `overview=false`), with every service: about 1 KB where the whole way took 6 KB here. The way is asked for when the ride is assigned.
- **At most 32 requests are in flight** (`maxConcurrent`); the rest wait their turn, and a request that is no longer needed is never sent. A request whose connection was closed under it is sent once more (`retries`): OSRM's server ends a connection after 512 requests without saying so.
- Mapbox and FOSSGIS stay as they were, for a demo without Docker or with live traffic.

### Consequences

Measured with OSRM 26.4.0 on a generated road network of the county's size (154,000 junctions; residential streets, arterials and expressways), on two shared cores:

- Preparing the road data took 12 s; the server uses 200 MB of memory. It answers a taxi's offer (taxi, pickup, dropoff) in 2.4 ms, and about 850 of them a second when asked 16 at a time; 350 a second for routes across the whole county. Mapbox's 300 a minute is 5 a second.
- In the simulated runs above, with the same roads asked without a limit: every offer was priced along the roads (2,012 of 2,012 and 5,474 of 5,474; none fell back, no request failed). The ride's time in the winning offer missed the time driven by 40 s (8 %) at 100 taxis, where it was 124 s, and by 46 s (9 %) at 300, where it was 228 s; the pickup's by 50 s and 43 s, where it was 80 s and 73 s. What is left comes from the coarsened places a dispatch shows and from taxis that move between offer and assignment.
- A ride takes fewer records, because no taxi is asked twice: 3.3 dispatch writes where there were 4.9, and 20.7 offers where there were 23.7. On a local PDS (40 taxis, 20 riders, `LOAD_OWN_ROUTES=1`) the calls fell from 1,150 a minute to 1,014 (`docs/Load_Test.md`).
- The taxis ask far more: 460 requests a minute at 100 taxis and 1,270 at 300 (78 and 160 when rationed), each answered in 26 to 28 ms on average while the runner, the coordinator and OSRM shared the two cores.
- The times are those of OSRM's car profile, without live traffic; rush hour looks like midnight. A demo that should show traffic keeps Mapbox.
- The road data ages; `prepare_osrm.sh` fetches it anew when run again. A place outside the prepared area is snapped to the nearest road inside it, so the area must hold every zone.
- Not yet run: the server with San Diego County's own extract, and the `osrm` container itself. The steps of `prepare_osrm.sh` ran with OSRM's tools outside Docker. `deploy/_deploy.md` (Routes of our own) ends with a request that shows whether the service answers.

## ADR-024: An agent that says it is available again has dropped its task

Date: 2026-12-08. Status: proposed (fix/dropped-rides-and-zone-fares).

### Context

An assigned task ends when its agent writes `completed` or `failed`, or when the agent never starts (ADR-010). ADR-010 left one case open: an agent that goes silent after it started still holds its task, and with ADR-008 the coordinator never assigns that agent again, even after a restart, which rebuilds the reservations from the stored tasks.

A restart of the agents is such a case, and the demo's deployment does it at every deploy: the runner's taxis start anew, know nothing of the rides they were on, and never write the end of them. On the demo server, after a reboot and a deploy on one evening, 88 of 99 assigned tasks were rides of taxis that had been restarted. The map showed those taxis as free; the coordinator did not ask them. Rides went to taxis far away while free ones stood next to the rider, and then to no one: a request found no agent to ask in two searches and ended in `noOffers`.

Reproduced on a local PDS (40 taxis, 20 riders, the runner and the coordinator stopped while 20 rides were under way and started again): the 20 taxis stayed reserved, and of the next 75 requests 49 ended in `noOffers`, 34 of them without a single agent asked.

### Decision

- **An agent reports busy while it carries a task out.** The SDK's status reporter already does, whatever the behavior says, and writes a status when the agent starts (ADR-017).
- **So an assigned agent that had started and now reports `available` no longer carries its task out.** The coordinator gives it `TasksConfig.abandonWindowMs` (60 s) from that status. Progress from the agent, or a busy status, calls the window off. Without either the task ends in `failed` with `taskState.failureReason` `agentAbandoned`, and the agent is free again.
- The window is needed because statuses and progress travel through different spaces: the status after a task's end can reach the coordinator before the `completed` it follows, and one written just before an assignment can arrive after the agent's first progress.
- The window counts from the first such status; later ones do not put it off. After a restart of the coordinator it counts from when the task space is followed again, as the start window does (ADR-010).
- A status from before the agent's first progress does not count: every agent is available when it is assigned. That case stays with the start window.

### Consequences

- In the reproduction above, with this change: the 20 rides ended as `agentAbandoned` about 90 s after the restart (the runner's start, then the window), and every taxi was asked again. The 16 requests made in those 90 s still ended in `noOffers`; none did after.
- A requester learns within about a minute that the ride will not be finished. As with `agentDidNotStart`, the task is not handed to another agent; the requester asks again. The SDK's task handle closes on it without waiting for an agent report.
- An agent that never reports a status is not affected: only an `available` status starts the window. An agent that dies and does not come back still holds its task. A deadline for that needs the coordinator to count on the status heartbeat (every 5 min from the SDK), which it does not yet.
- An agent whose `completed` cannot be written for longer than the window, after its `available` status was, has its task marked failed. The agent is free either way.
- Tasks stranded before this change are not ended by it until their agents report a status again, which every running agent does within 5 minutes.

## ADR-025: The deployment can register identities at a PLC directory of its own

Date: 2026-12-09. Status: proposed (feat/own-plc-directory).

### Context

Every account on a PDS has a `did:plc`, and the PDS registers it at a PLC directory when it creates the account. The deployment used the public one, `plc.directory` (ADR-011). That directory limits how many identities one server may register and publishes no number.

The demo's accounts are synthetic: taxis, crowd riders and a rider for every person who signs in. To find the system's limits they are needed in large numbers and quickly: the server was raised from 200 taxis and 40 riders to 400 and 120, and the aim is 10,000 and 6,000. On the evening of the raise, about 280 new accounts within a few minutes went through; then the directory refused. The PDS passes that on as "Unable to perform PLC operation", and the people who tried to sign in next could not get a rider. Nothing was wrong with the invite codes or the accounts that existed.

At a pace the public directory might tolerate (ten a minute was the guess), 16,000 accounts take more than a day, with no promise that they go through; and registering thousands of throwaway identities there is what its limits are for.

### Options

| Option | For | Against |
| --- | --- | --- |
| Stay on `plc.directory`: accounts made slowly ahead of time, riders' accounts used again | identities stay public; no new service | days for a large fleet; the limit is unknown and someone else's; a sign-in with no account ready still depends on it |
| **A PLC directory of our own, laid over the public one** | any number of accounts at once; nothing outside is asked when a person signs in; the address was a setting everywhere already (`identity.plcUrl`, `PDS_DID_PLC_URL`), and the tests run on a private directory of the same software | new identities are known only inside the deployment; one more process and one more file to back up |
| A directory of our own instead of the public one | the simplest to reason about | the coordinator's identity and every account that exists would have to be made anew |
| `did:web` for the synthetic accounts | no directory at all | the PDS creates `did:plc` accounts; `did:web` needs a document served per account and a different sign-up |

### Decision

- **The deployment runs its own PLC directory** (`core/hivemind_pds/plc_directory.ts`, service `plc`): `@did-plc/server`, the server `plc.directory` runs and the local test network starts in memory. Every operation is checked by `@did-plc/lib` as there. Its operations are kept in one SQLite file (WAL, written to disk before an answer, as the coordinator's stores, ADR-022) instead of the server's Postgres, which would be one more service for a log that only grows.
- **It lies over the public directory.** A new identity (an operation with no previous one) is registered here. A request about an identity that is not held here, read or update, is passed on to `plc.directory`. So the coordinator's identity and the accounts made before stay what they are, and only new identities are private.
- **One switch** (`deploy/use_plc.sh own | public | status`) sets the directory's address for the PDS (`PDS_DID_PLC_URL`) and for the coordinator and the demo runner (`identity.plcUrl`) and starts them again. The directory itself always runs; with the public address in use, no one asks it.
- **The PDS resolves DIDs at an `http://` directory with the plain fetch** (`deploy/pds_server.mjs`). Its resolver otherwise refuses `http:` and private addresses, to keep requests it makes for others out of the inside of a network; without the exemption it creates an account and then cannot resolve it ("Forbidden protocol"). The directory's address is the operator's setting, and everything else the PDS fetches stays guarded. The coordinator's resolver already did the same for the local network.
- The protocol does not change: records, spaces, attestations and DID documents are as before. Only where a `did:plc` is looked up differs.

### Consequences

- Accounts are made as fast as the PDS makes them: 30 in 1.5 s on the test machine against the production PDS, so thousands are a matter of minutes, and a sign-in no longer waits for a service outside the deployment.
- **Identities registered here cannot be resolved by anyone outside the deployment**: not by Bluesky's relay or app, not by another PDS. The demo uses neither. A deployment whose accounts should take part in the public network stays on, or switches back to, `plc.directory`.
- **Switching back leaves the synthetic accounts behind.** With the public address in use, the accounts made on the own directory still log in at the PDS, but their identities cannot be resolved (the PDS answers from its cache for up to a day, the coordinator not at all). The demo must then run at a size whose accounts were made on `plc.directory`; `use_plc.sh public` says how many identities are affected. Switching to the own directory again makes them usable again.
- Reads of the older, public identities still go to `plc.directory`, through the own directory, as often as the PDS and the coordinator ask (both cache). If the public directory cannot be reached, those identities cannot be resolved anew; the ones registered here can.
- The directory's file (`plc-data` volume) is part of the backup. Losing it loses every identity registered here: their accounts would have to be made again.
- The directory is reachable only from the other containers. It takes operations from whoever reaches it, as a PLC directory does: each must be signed by a key the identity names.
- Checked: the directory with the PLC client the PDS uses (registering, updating, refusing an operation signed with a foreign key, a restart, passing reads and updates on, 40 registrations at once), and the production PDS (`deploy/pds_server.mjs`, not the test build) switched from a stand-in public directory to the own one and back. Not checked: `plc.directory` itself as the upstream, which the test machine cannot reach.

## ADR-026: Records stay on the PDS; the demo clears its requests between sessions

Date: 2026-12-09. Status: proposed (fix/observer-this-run).

### Context

A request is a record in the rider's repository, in the request intake space. Nothing removes it when its ride ends, and the same holds for offers, task states and assignments: what was written stays on the PDS. The coordinator and the demo runner read the request intake from its beginning at every start.

For a production network that is what we want. A restart or a crash must not lose the requests and tasks of real riders: the coordinator picks up from its own store and from what the spaces still hold, and the records are what a later dispute or bill refers to.

For the demo it became a fault. A session's rides are worth nothing once the session is over, yet they stayed. After a run with 2,000 taxis and 1,200 riders the intake held thousands of requests, and at every start the runner's protocol observer followed the task space of each one, retrying a failed call every 250 ms. The runner opened 14,000 to 26,000 connections to the PDS during a start, calls failed with "other side closed", and a login caught among them ended the runner, again and again. With the protocol log off the same runner started at once.

### Options

| Option | For | Against |
| --- | --- | --- |
| Leave everything, read everything | nothing to build | every start pays for every earlier session; the demo stopped starting |
| A requester deletes its request when the ride ends | the intake never grows | changes the protocol for everyone: production loses the record it wants to keep, and a deleted request means "cancel" today |
| Empty the PDS's data folder between sessions | nothing left at all | loses the accounts, the identities and the coordinator's set-up with them |
| **Keep the records by default; the demo clears its own requests between sessions and reads only its own session** | production keeps what it needs; a demo start costs the same whatever ran before; no change to the protocol | two rules to know: what the protocol keeps, and what the demo throws away |

### Decision

- **The protocol and the coordinator keep requests.** No part of the core deletes a request after its ride. How long a production network keeps records, and who may ask for their removal, is a retention rule still to be written; it is not decided here.
- **The demo always clears between sessions.** When the runner starts on a PDS, each of its riders that existed before deletes its own records in the request intake (`Participant.clearRequests`, `com.atproto.space.clearRecords`), before it registers. A requester may delete its own records, so this needs no new right.
- **Riders the session does not use are cleared by hand** (`demo/autonomous_taxi/clear_requests.ts`): after a session with a larger crowd, the accounts beyond the current one still hold their requests (`deploy/_deploy.md`, Stop, update, back up).
- **The demo's protocol log follows only this session's tasks** (`ObserverConfig.tasksSince`, set to when the runner connects). An earlier request is still logged as a record of the intake; its task space is not followed. Without the setting, as the coordinator's own observer runs (`--log`), every request is followed as before.

### Consequences

- A demo start no longer grows with what ran before it. Checked on a local PDS with 60 taxis and 30 riders: the second start saw the 30 requests of the first session and read nothing of their tasks, and the third start saw none of them. The observer reads the intake before the riders have cleared it, so a start still sees the requests of the session just before it, once.
- A demo ride leaves no request behind once the next session starts. Whoever wants to keep a session's protocol writes its log to a file (`run_demo.ts --log`).
- Rides under way when the runner stops are not ended by the clearing: in the check the coordinator kept those tasks until it failed them as it does after any restart of the runner (ADR-024).
- Offers, task spaces and the coordinator's own records are not cleared. Offers stay in the offer intake, which the coordinator also reads at every start; they did not keep the runner from starting, and clearing them the same way is the next step if starts get slow.
- The rule is the demo's alone. A deployment for real riders must not run `clear_requests.ts` and has no runner that clears: there the records are the point.

