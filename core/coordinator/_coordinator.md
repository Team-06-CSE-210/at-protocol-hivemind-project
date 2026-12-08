# Coordinator

The Hivemind coordinator: it registers participants, answers the access checks of every managed space, and runs each task from request to result (`core/protocol/interfaces/external/task_lifecycle.md`). It is the authority of every Hivemind space; its account lives on the Hivemind PDS (`core/hivemind_pds/`).

| Folder or file | What it holds |
| --- | --- |
| `config/` | Parameters only, as config objects: a type `<Context>Config` and its defaults `DEFAULT_<CONTEXT>_CONFIG` (style sheet, section 6). |
| `library/` | Functions only: the rules (task lifecycle, access, registration, scoring, billing, what the protocol observer reads from records), the clock and reading secrets. No network, no storage. |
| `authentication/` | Who is calling and who the coordinator is: login, service-auth verification, the attestation signer, the DID document. |
| `data/` | Storage behind the interfaces in `stores.ts`: SQLite for running, memory for tests, one contract test for both. Every call runs on the coordinator's event loop, so none may grow with the tasks that have ended: the open tasks are found through an index, statements are prepared once, and the file uses a write-ahead log (ADR-022). |
| `runtime/` | The running parts: task runner, the load monitor of two-step offers and of the pre-filter (`load_monitor.ts`), the agents' reported statuses (`agent_status_index.ts`), public-record indexer, API handlers, XRPC server, billing, and the protocol observer. |
| `main.ts` | Entry point: `startCoordinator()` wires everything from what it is given; `selectServices()` picks the services from `services/`; `startNetworkCoordinator()` builds the real dependencies and starts it on a PDS, and `main()` does that with the secrets from the environment until Ctrl+C; `startInMemoryCoordinator()` starts a coordinator on the in-memory network (demo, tests) and returns its attestation key (`attestationDidKey`), since that network resolves no DID documents. |

## Starting it

```
npm run coordinator -- [--local] [--config <file>] [--log <file>]
```

| Flag | Configs |
| --- | --- |
| none | the production values (`DEFAULT_COORDINATOR_CONFIGS`) |
| `--local` | the local Hivemind PDS of `npm run pds:local`: `coordinator.test`, PDS on 2583, PLC on 2582, service on 2590, data in memory, operators active without payment (`LOCAL_COORDINATOR_CONFIGS`) |
| `--config <file>` | a JSON file whose sections (`identity`, `runtime`, `data`, `observer`, `tasks`, `billing`) override single values, after `--local` if both are given; an unknown setting or a value of the wrong type stops the start. A `demo` section is the demo runner's. The deployment's file is `deploy/hivemind.example.json`. |
| `--log <file>` | write the protocol log there (`ObserverConfig.logFile`) |

The secrets always come from the environment (Secrets, below); `npm run coordinator` reads `.env` if there is one.

## Config and library

| Config | Read by |
| --- | --- |
| `identity_config.ts` | account, PDS, PLC directory, did:web domain, service and key fragments |
| `tasks_config.ts` | answer-window bounds, the selection window, the assigned agent's start window (ADR-010), the interval of assignment rounds (`assignmentIntervalMs`, 10 s; 0 for none; ADR-012) and the shortest answer window in rounds (`minAnswerWindowRounds`, 1.5), the pre-filter (ADR-017: `candidatesPerTask` 20, `searchBatches` 3, `searchGrowthFactor` 2, `candidateBudgetPerMinute` 1,200, `minCandidatesPerTask` 10, `statusMaxAgeMs` 10 min; per task type where set) and the retry delays for failed writes (`library/task_rules.ts`) |
| `billing_config.ts` | pricing (`library/billing_rules.ts`), and whether operators wait for a payment before they are active (`paymentRequired`; false without the payment service) |
| `runtime_config.ts` | how spaces are followed (`followSpaces`: push or poll, ADR-016), the notification URL, resync and poll intervals, firehose (and those of further PDSes no relay gathers, `moreFirehoseUrls`, ADR-019), XRPC port |
| `data_config.ts` | database file |

`identity_config.ts`, `runtime_config.ts` and `data_config.ts` also hold the local values (`LOCAL_*_CONFIG`) that `--local` uses.
| `environment_config.ts` | names of the environment variables holding the secrets (`library/environment.ts`) |
| `observer_config.ts` | the protocol log: file, whether records are logged, retry and grace periods (`library/observation_rules.ts`) |

## How a task runs

1. **Request intake.** `runtime/task_runner.ts` reads `requester.request` records through the space service. Active requesters only; an unsupported task type ends in `noCoverage`.
2. **Routing.** The routing service picks the feeds by task type and coverage; the coordinator then drops private feeds the requester is not allowlisted for.
3. **Dispatch.** Task space, `collecting` state and one coarsened dispatch per feed; the deadline is `respondBy`, with assignment rounds at least 1.5 intervals.
   Pre-filtered (ADR-017): the dispatches name the agents that may answer (`candidates`). The agents report their status into the offer intake (`agent.status`), which `runtime/agent_status_index.ts` keeps in memory. The task runner ranks the eligible agents not assigned elsewhere: available ones by the task type's `candidateScore` (a ride: distance to the pickup, with seats enough), then those without a status; busy ones and those that do not fit are left out. The first batch names `candidatesPerTask` (20) of them. Where no agent takes the task (no accepted offer, or none free when assigning), the next batch names `searchGrowthFactor` (2) times as many, keeping the earlier ones and their answers, with a new `respondBy`, up to `searchBatches` (3); then `noOffers`. `taskState#search` shows the batch, the batches and how many were asked. A request with `widestSearch` starts at the last batch. With assignment rounds, a batch that finds no agent to add (none free yet, or all asked already) lasts until the next round, even if an agent asked before has not answered (it had its answer window), so the search widens one batch per round that could not assign the task: three batches take two to three intervals (20 to 30 s) when the agents asked answer, longer when a batch names agents that do not, which it waits for up to its `respondBy`; an agent freed meanwhile is asked by the next. The dispatches are written again only when a batch names someone new (`written.call`), since every agent of a feed reads each change; a batch that names no one writes none. Without rounds such a batch is skipped, and with no free agent at all the task ends in `noOffers` at once. The load monitor counts the agents named per minute and task type: past `candidateBudgetPerMinute` a batch shrinks, never below `minCandidatesPerTask` (10, grown like the batches).
4. **Offer intake.** Offers from eligible agents the dispatches name only, before `respondBy`. An offer change that cannot be stored is tried again with the delays of ADR-007 while it can still matter (ADR-009); an answer from the same agent for the same task that arrives later supersedes a pending retry. Collection ends early once every agent named has answered (for a task stored before ADR-017, every eligible agent).
   Two-step offers (ADR-013): where the task type has a refinement profile (`TaskTypeModule.refinement`; the ride's: road route requests, 200 a minute, at most 3 agents, 3 s) and quick offers came in, the end of collecting them first asks the agents of the best quick offers for precise ones, by the ranking of every accepted offer. How many: the budget per minute left in `runtime/load_monitor.ts`, shared by the tasks of the type that wait for this decision, at most the profile's maximum and the 100 a dispatch can name (`TasksConfig.refinementBudgetsPerMinute`, also in a `--config` file, replaces a type's budget). A shortlist is taken from the budget as it is sized, so tasks sizing theirs at the same time cannot overspend it; after a restart, what the open tasks asked for in the last minute still counts. The dispatches name them (`refine`); from then on only they may answer, until its `respondBy`, even if the quick offers ended before theirs, and collection ends early once they all have. Then the offers that count are theirs and the precise ones of the others; the quick offers of the others are a fallback, ranked among themselves and taken only where no offer that counts can serve the task (in a round: where it serves one more task; in choose mode: the options only if none of the others is left). With no budget left, no one is asked and the quick offers count.
5. **Ranking.** The matching service ranks the accepted offers with the task type's default criteria, each value in proportion to the best offer's (ADR-021). If the ranking throws, the task ends in `failed` and the error is reported. With assignment rounds (ADR-012), a task whose collection has ended waits in `collecting` for the next round, at the next multiple of `assignmentIntervalMs` (10 s) since 1970. A round takes every such task at once: the auto-mode tasks first, all together, through the matching service's `assignRound` (one offer per task, each agent once, as many tasks served as possible and the best plan among those, each offer scored against the best of its own task); then the choose-mode tasks get their options from the agents still free. A round runs in a queue of its own and changes each task in that task's queue, where it checks again that the task's collection has ended (a withdrawn answer can reopen it until its deadline); choose-mode options are ranked there from the task's current offers. After a restart, the first round assigns what collected meanwhile. With `assignmentIntervalMs` 0, each task is ranked and assigned as soon as its collection ends.
6. **Assignment.** An agent holds at most one active task, so the last step before assigning checks that the agent is still free and reserves it (ADR-008); in a round, a task whose planned agent was taken meanwhile tries its next offer that the round did not plan for another task. Just before that, agents that lost their access to every feed of the task since they offered are skipped. Auto mode assigns the best offer from a free agent; choose mode lists only free agents that still have access and waits for the requester's selection until `selectBy`, assigning the next free option if the chosen agent took another task meanwhile. With no free agent the task ends in `noOffers`. The reservations are kept in memory and rebuilt from the stored tasks at start. The assignment is signed (`authentication/attestation_signer.ts`) and counted once for billing.
7. **Result.** The assigned agent's `completed` or `failed` progress ends the task; deleting the request cancels it. An agent that reports no progress at all within `startWindowMs` (60 s) of its assignment has not started, crashed or refused it: the task ends in `failed` (`failureReason: agentDidNotStart`) and the agent is free again (ADR-010). After a restart the window counts again from when the coordinator follows the task space again. An agent that had started and then reports itself available again (`agent.status`) no longer carries the task out, a restart being the usual cause: unless it reports progress or busy within `abandonWindowMs` (60 s), the task ends in `failed` (`failureReason: agentAbandoned`) and the agent is free again (ADR-024).

Every phase change is stored first, marked as not yet published, and then published: the space writes and the billing it implies. A later phase makes only the writes it adds (`TaskRecord.written`): the task space and its requester once, the assignment and the winner's membership once, the dispatches closed by naming the winner once the task is assigned (ADR-018) and deleted once it ends. All of them can be repeated, so a write that fails is simply tried again, after `firstRetryDelayMs` and then with a doubling delay up to `maxRetryDelayMs` (`config/tasks_config.ts`), and again after a restart, until it succeeds. Deadlines run on the stored phase and do not wait for the spaces. After a restart, running tasks are written again in full and their deadlines re-armed; ended tasks only get the writes they still owe (`core/protocol/interfaces/external/task_lifecycle.md`, Failed writes; ADR-007).

## Protocol log

`runtime/protocol_observer.ts` follows what is written on the protocol with the coordinator's account, which as the space authority may read every space: the public records (feed declarations, agent profiles), both intakes, every feed space and every task space. It only reads, and the coordinator does not depend on it. It reports a protocol log (`core/protocol/interfaces/internal/protocol_log.ts`), one entry each:

| Entry | What it says |
| --- | --- |
| `record` | a record created, changed or deleted: place, space, author, collection, record key, task, the author's own timestamp, and the record itself only if `includeRecords` is on |
| `timing` | a task reached a step (`requested`, `dispatched`, `firstAnswer`, `collected`, `assigned`, `ended`), with the milliseconds since the observer received the request |
| `anomaly` | a record that breaks a rule: `invalidRecord` (not its lexicon), `wrongWriter` (a role that may not write it there), `afterEnd` (a phase or progress after the end phase), `lateOffer` (dated at or after `respondBy`, or for an agent asked for a precise offer the refinement's), `agentBusy` (assigned while holding another active task, ADR-008), `dispatchLeftOpen` (still open after the task stopped collecting) |

- **Where it runs.** `main()` starts one when `ObserverConfig.logFile` is set and appends the log there as JSON lines; it is off by default. The observer gets its own gateway without a revision store, so it reads every space from the start and its watches do not move the coordinator's. `startInMemoryCoordinator()` starts one when given `onProtocolLog`; the taxi demo shows the log on its map.
- **Timing.** `sinceRequestMs` is measured on the observer's clock and is only as fine as its gateway: on a PDS a change arrives once the space host notified it and it was read (or, polling, within 2 s by default), on the in-memory network deliveries are immediate. Every record also carries its author's own timestamp (`writtenAt`), from which exact durations can be computed afterwards, on the authors' clocks.
- **Following spaces.** A task space or feed space the coordinator has not created yet refuses the observer; it tries again every `spaceRetryMs` until `spaceTimeoutMs`, and a task space at once when its first dispatch shows it exists. `whenFollowing(space)` resolves once a space is followed.
- **Cross-space rules wait.** Spaces sync separately, so a dispatch's deletion, the dispatch that asks an agent for a precise offer, or an agent's previous end phase can arrive after the record that depends on it. `dispatchLeftOpen` and `agentBusy` are reported only after `crossSpaceGraceMs`, and so is a `lateOffer` from an agent not yet known to be asked (ADR-013).
- **The offer intake is optional.** Following it, the observer reads every answer once more than the coordinator does. `ObserverConfig.followOfferIntake: false` leaves it out: no offers in the log, no `firstAnswer` and no `lateOffer`; the taxi demo does so when a crowd of riders runs.
- **Personal data.** Requests and assignments carry exact pickups and dropoffs, so records stay out of the log unless `includeRecords` is on (the demo turns it on).
- **Not seen:** calls (`register`, `checkAccess`) are not records, and records the space host hides (writes without access) never reach anyone.

## Calls

`runtime/xrpc_server.ts` verifies the service-auth token of every call (`authentication/service_auth.ts`), then hands the caller's DID to `runtime/api_handlers.ts`:

| Method | Called by |
| --- | --- |
| `com.hivemind-network.coordinator.register` | requesters, operators, operators for their agents |
| `com.hivemind-network.coordinator.setFeedMember` | owners of private feeds |
| `com.hivemind-network.coordinator.setTimingScale` | the coordinator's own account: stretches the interval of the assignment rounds and the feeds' answer windows, in percent of the configured and declared ones (ADR-020); held in memory, 100 after a restart. The demo calls it when its simulation's speed changes |
| `com.atproto.managedspace.checkAccess` | the coordinator's own PDS, for both intakes and every feed space: may the account read, and may it write (ADR-015) |

With `runtime.followSpaces` "push" (the default), the same server also answers the space host's notifications for the coordinator's `SpaceSync` (ADR-016): `com.atproto.space.confirmRegistration` and `com.atproto.space.notifySpaceUpdate`. They carry no service auth; the token in each body, which only the coordinator and the space host know, is the proof. The server therefore listens before the coordinator follows its first space, and answers the API's own calls with 503 `NotReady` until the coordinator runs.

## Identity

The coordinator's DID document must carry two entries besides the PDS's own (ADR-006):

| Entry | Used by |
| --- | --- |
| `#hivemind_coordinator` | PDSes, to reach `checkAccess` before a write to a managed space lands |
| `#hivemind_attestation` | agents, to verify an assignment's signature |

`main()` checks both at startup and refuses to start if one is missing or outdated (`identityProblems` in `authentication/did_document.ts`).

- Locally, `core/hivemind_pds/start_local.ts` publishes them in the coordinator's did:plc.
- In the demo deployment the coordinator is a did:plc too (ADR-011); `scripts/set_up_coordinator.ts` creates its account and publishes them (`deploy/_deploy.md`).
- In production, `scripts/did_document.ts` builds the did:web document; the web host serves it at `https://<webDomain>/.well-known/did.json`. Run it again after rotating the attestation key or changing `serviceUrl`.

## Secrets

The account password and the attestation key come from environment variables (`config/environment_config.ts`), never from code or config files. `scripts/generate_attestation_key.ts` makes a new attestation key.

## Not finished

- An agent that goes silent after its first progress still holds its task: a deadline for that needs regular progress from agents, which the protocol does not ask for yet (ADR-010).
- Feed declarations cannot carry scoring weights yet, so the task type's default criteria always apply (`library/scoring.ts` already handles feed weights).
- The firehose delivers new changes only. Records written before the coordinator started reach the index when they change, or when `register` and `setFeedMember` read them directly. Records carry no revision in the index, so such a direct read can replace a newer firehose change with an older copy. Both go away once the coordinator saves its firehose position and resumes from it.
- The SDK's `AttestationVerifier` must encode assignments exactly like `attestedBytes` in `authentication/attestation_signer.ts`.
