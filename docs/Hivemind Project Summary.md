# Hivemind Project Summary

Hivemind: A Protocol for Communication between Agents & Distributed Systems using the AT Protocol.

`2026-12-09` · `release 1.1` · `Team 06, CSE 210`

This report says what the project built, how it works and why it is built this way. It replaces nothing: the decisions are in `docs/ADR.md`, the commands in `README.md`, and each folder has its own overview (`_<folder>.md`). `docs/Hivemind Preliminary Prototype Summary.md` and `docs/Hivemind Glossary.md` describe the first prototype and are kept as they were.

## 1. What Hivemind is

People ask for a task, machines offer to do it, and a coordinator picks one. Our first task type is a ride: a rider asks for one and autonomous taxis bid for it. The same protocol is meant for other machines later, such as delivery robots or charging points.

Everything travels as AT Protocol records, the protocol behind Bluesky. That gives every participant an identity (a DID), a place for its data (a PDS) and signed records, without us inventing any of it. What we add is the part atproto does not have: a way to ask, answer and assign in private.

| Role | Who | What it does |
| --- | --- | --- |
| Requester | a person, through an app | writes a request, follows its task, may choose among offers |
| Agent | a machine (a taxi) | publishes a profile, reports its status, answers dispatches, carries out an assignment |
| Operator | the company that runs agents | registers with the coordinator and enrolls its agents |
| Feed owner | whoever defines a service area | declares a feed: an area, the task types in it, public or private |
| Coordinator | Hivemind | routes requests, collects offers, ranks them, assigns, signs |

## 2. Architecture

![Who writes what, where](hivemind_project_summary/01_overview.svg)

*Figure 1. The system at a glance: three kinds of participant, the spaces on the Hivemind PDS, and the coordinator.*

The numbers follow one ride: the requester writes a request (1), the coordinator reads it (2) and posts a coarsened copy into the feeds that cover it (3), agents read it (4) and answer (5), the coordinator reads the answers (6), assigns one and writes that into the task's own space (7), the agent reports its progress there (8), and the requester follows along (9).

There are two layers of data.

- **Public records** say who takes part: an agent's profile and a feed's declaration. They live in ordinary atproto repositories and reach the firehose, which is how the coordinator learns of them.
- **Spaces** hold everything about a task. A space is atproto's permissioned data: a set of records only some accounts may read or write, hosted by a PDS and never sent to the firehose. The coordinator is the authority of every space. The PDS asks it, live, whether an account may read or write (`checkAccess`).

Four kinds of space carry a task:

| Space | How many | Who writes | Who reads |
| --- | --- | --- | --- |
| Request intake | one | active requesters | the coordinator only |
| Offer intake | one | active agents of active operators | the coordinator only |
| Feed space | one per feed | the coordinator | agents eligible for the feed |
| Task space | one per request | the coordinator, the requester, the assigned agent | the requester and the assigned agent |

The first three are managed spaces, where the coordinator decides each access when asked. A task space is a member space with an explicit member list: the requester from the start, the winning agent once it is assigned.

Requests and offers go to the coordinator alone, so demand and prices stay private. Agents see only a coarsened copy of a request, and only the winner sees the exact one. The requester sees offers only as the options the coordinator ranked for it, and only in choose mode.

![Who can see what](hivemind_project_summary/02_who_sees_what.svg)

*Figure 2. What each party can read and write over the life of one task.*

The coordinator has two entries in its DID document: `#hivemind_coordinator`, the address of its API, and `#hivemind_attestation`, the public half of the key that signs assignments. It refuses to start if they are missing (ADR-006). An agent checks that signature before it acts on an assignment.

## 3. Tech stack

| Part | What we use |
| --- | --- |
| Language and runtime | TypeScript on Node.js 24, ES modules |
| atproto | the Spaces public beta of 2026-12-04, pinned: `@atproto/pds` 0.6.4, `@atproto/space` 0.1.0, `@atproto/api` 0.33.1 (ADR-015) |
| Message types | atproto lexicons (JSON), compiled to TypeScript by `npm run lex:build` |
| Storage | SQLite through Node's built-in `node:sqlite` for the coordinator and the PLC directory; the PDS keeps one SQLite file per account |
| Demo page | Next.js 16, React 19, Leaflet |
| Routes | OSRM on OpenStreetMap roads, our own server or a public one; Mapbox as an option |
| Lint and format | Biome |
| Tests | Node's test runner, with in-process PDSes from `@atproto/dev-env` |
| Deployment | Docker Compose, Caddy for HTTPS, GitHub Actions |

The code is about 26,700 lines of TypeScript outside tests, 22,300 lines of tests (728 tests in 61 files) and 5,200 lines for the page.

## 4. The repository and its core

Imports point toward `core/` and never out of it. The one exception is `core/coordinator/main.ts`, which picks the services.

| Folder | What it is |
| --- | --- |
| `core/protocol/` | the protocol: message types, space policies, task type modules, every interface, and the gateways to atproto |
| `core/coordinator/` | the coordinator |
| `core/hivemind_pds/` | settings and tools for our PDS, the local PDS, the PLC directory of our own |
| `services/` | parts the coordinator calls through an interface and that can be swapped: matching, routing, spaces, payment |
| `hivemind_sdk/` | what requesters, agents and organizations use |
| `demo/`, `view/` | the taxi demo and its page |
| `deploy/` | the server deployment |

`core/` is what Hivemind runs and owns; `services/` is what could be replaced without touching anything else (ADR-003, ADR-004). A new matching algorithm is a new class behind `MatchingEngine`, chosen in one place.

![The folders and their imports](hivemind_project_summary/03_repository.svg)

*Figure 3. The folders of the repository and the direction of their imports.*

**The gateway** (`AtprotoGateway`) is how all code talks to atproto: write and delete records, follow a space, call a procedure. It has two implementations that pass the same contract test: `PdsGateway` against a real PDS, and `LocalSimGateway` on a network simulated in one process. That is why the whole system, coordinator included, runs in a unit test.

**The coordinator** is split by kind of code, not by feature:

- `config/`: every tunable value, as config objects. No constants hidden in functions.
- `library/`: pure functions, the rules of the protocol. No network, no storage.
- `authentication/`: who is calling, and the attestation signer.
- `data/`: the stores, SQLite for running and memory for tests, behind one contract.
- `runtime/`: the running parts. The task runner drives each task; the indexer follows the firehose for profiles and feeds; the API handlers answer `register`, `setFeedMember`, `setTimingScale` and the PDS's `checkAccess`; the load monitor keeps the budgets for offers and candidates (section 8); the protocol observer writes the protocol log.

![Inside the coordinator](hivemind_project_summary/04_coordinator.svg)

*Figure 4. The coordinator by folder, with what comes in on the left and the services it calls on the right.*

**The SDK** hides spaces, credentials and signatures. A requester calls `request()` and gets a task handle with `onState`, `onAssignment`, `onProgress`, `select` and `cancel`. An agent implements a behavior with `onDispatch` and `onAssignment`; the SDK does the rest. An organization registers as operator, enrolls agents, declares feeds.

## 5. The protocol

### Message types

A message type is a lexicon, the atproto counterpart of a ROS `.msg` file. General record types are shared by every task type; an application only fills their payload slots.

| Record (`com.hivemind-network.…`) | Written by | Lives in |
| --- | --- | --- |
| `requester.request` | requester | request intake |
| `requester.selection` | requester | task space |
| `agent.profile` | agent | public repository |
| `agent.status` | agent | offer intake |
| `agent.offer` | agent | offer intake |
| `agent.progress` | assigned agent | task space |
| `coordinator.dispatch` | coordinator | feed space |
| `coordinator.taskState` | coordinator | task space |
| `coordinator.assignment` | coordinator | task space |
| `feed.declaration` | feed owner | public repository |

A few rules shape all of them:

- **A task type is one lexicon** with a `#request` and an `#offer`, named after the task and not the machine: `com.hivemind-network.mobility.ride`. The payload slots of the general records are open unions, so a new task type plugs in without changing them.
- **No floats.** Lexicons have none, so coordinates are integers of ten-millionths of a degree (`latE7`, `lonE7`) and money is in minor units.
- **Deleting is part of the protocol.** A requester cancels by deleting its request, an agent withdraws by deleting its offer, the coordinator closes a dispatch by deleting it.
- **Readers enforce roles.** A PDS grants access per space, not per record type, so every reader drops records written by the wrong role. The space policies (`policy_types/`) say which role may write what.
- **The namespace is ours.** `com.hivemind-network.*` under the domain the team owns, so the lexicons can be published (ADR-002).

### Task phases

A task is `collecting`, then possibly `awaitingSelection`, then `assigned`, and ends in one of `completed`, `failed`, `cancelled`, `expired`, `noOffers` or `noCoverage`. The coordinator writes the current phase as `taskState` in the task space, which is how the requester follows it.

![The phases of a task](hivemind_project_summary/05_task_phases.svg)

*Figure 5. Every way a task can run and end.*

### Following a space

Reading a space takes five steps, all inside the gateway: a delegation token from the reader's own PDS, a credential from the space's host that is bound to the reader's key and valid for ten minutes, the list of writers, each writer's records, and afterwards only what changed. At first we polled every space every two seconds. Now the host notifies us of a change, and one process registers once per space however many of its accounts follow it (ADR-016).

## 6. From a request to an assignment

Nine steps take a request to a finished ride. Figure 6 shows the same path message by message.

![One ride as a sequence](hivemind_project_summary/06_sequence.svg)

*Figure 6. One ride as seventeen messages. Orange: the coordinator writes. Black: a participant writes. Blue: a read.*

1. **Request.** The rider's app picks a random task ID and writes `requester.request` into the request intake: pickup, destination, passengers, auto or choose mode. The PDS asks the coordinator whether this account may write there.
2. **Routing.** The coordinator finds the feeds that take rides and cover the pickup, and drops private feeds the rider is not allowed in. No feed: the task ends in `noCoverage`.
3. **Dispatch.** It creates the task space with the rider as member, writes `collecting`, and posts one dispatch per feed: the request with its places rounded to about 500 m, a deadline (`respondBy`), and the list of agents that may answer.
4. **Offers.** Each named taxi decides. An offer says when it could pick up, the price and the trip time; a decline says why not. Both go to the offer intake.
5. **Collection ends** at the deadline, or earlier once every named agent has answered.
6. **Ranking and assignment.** At its next assignment round the coordinator ranks the offers. In auto mode it assigns the best one. In choose mode it writes the best few as options and waits for the rider's `selection`.
7. **Assignment.** It checks once more that the agent is free, reserves it, adds it to the task space and writes a signed `assignment` with the exact request.
8. **Outcome.** The dispatches are rewritten to name the winner, so the others know they lost without asking.
9. **The ride.** The winner verifies the signature and reports `accepted`, `enRoute`, `arrived`, `inProgress` and `completed` as `agent.progress`.

In one ride we timed on the demo server, the assignment came 12 seconds after the request. Most of that is the wait for the next round.

## 7. Request routing in depth

Routing answers one question: which feeds does this request go to? The routing service (`services/routing_service/`) answers it from the feed declarations the coordinator has indexed.

- A feed matches if its task types include the request's and its coverage contains every routing point. For a ride the routing point is the pickup.
- Coverage is a circle or a polygon. Circles use great-circle distance. Polygons use the crossing-number test in exact integer arithmetic, so a point on the border counts as inside and nothing depends on rounding.
- A feed may ask to cover whole tasks (`coversWholeTask`, ADR-014). Then the destination must lie inside it too. The demo's campus shuttle zone works this way.
- Private feeds are filtered afterwards by the coordinator, from the feed owner's allowlist.
- A request with no matching feed ends at once in `noCoverage`.

![Request routing](hivemind_project_summary/07_request_routing.svg)

*Figure 7. Five pickups and the feeds each one reaches.*

Zones may overlap, and in the demo they do: a ride downtown is offered in three feeds at once, and the fares are set so that each zone's own taxis are cheapest for rides of its size.

## 8. Offer routing in depth

`docs/offer_routing.md` walks through this path record by record. The short version:

**Only the best-placed agents are asked** (ADR-017). Each agent keeps an `agent.status` in the offer intake: available or busy, its position rounded to about 500 m, its capacity. For a new task the coordinator ranks the free, eligible agents by how well they fit (for a ride: distance to the pickup, enough seats) and names the first 20 in the dispatch. If none takes the task, the second batch widens to 40 in all and the third to 80. After the third the task ends in `noOffers`. Under load the batches shrink, to no fewer than 10 agents in the first. Before this, every taxi in a zone answered every request, so the offer traffic grew with the fleet times the demand.

![Pre-filtered dispatch](hivemind_project_summary/08_prefiltered_dispatch.svg)

*Figure 8. One search in three batches. The taxi positions are made up; the batch sizes are the defaults.*

**The load monitor and the candidate budget.** Each agent a dispatch names writes an answer, and the coordinator reads each one. Offers are the most frequent write on the PDS, so the number of agents asked is what the coordinator has to keep in hand. The load monitor (`core/coordinator/runtime/load_monitor.ts`) does that. It counts, per task type, how many agents the dispatches named in the last 60 seconds and holds the count against a budget: 1,200 a minute by default.

- A batch names its target (20, 40, 80) less what the budget no longer allows.
- It never names fewer than 10, 20 and 40, and never fewer than the batches before it, so a search still widens under load.
- A full first batch names 20, so about 60 new tasks a minute use the budget up. Beyond that, first batches shrink toward 10.

The count lives in memory, and a deployment can set its own budget per task type. This is the budget that is at work on the demo server.

![The load monitor](hivemind_project_summary/09_load_monitor.svg)

*Figure 9. Left: how the first batch shrinks as the candidate budget runs out. Right: the fallback's shortlist, which the next paragraphs explain.*

**Offers along the roads, in one step.** A named taxi asks the deployment's own route server for the ride's distance and time and answers with a precise offer right away (section 11 describes that server). The coordinator ranks those offers as they come. This is the normal case.

**The fallback: two-step offers** (ADR-013). Before we had a route server of our own, routes came from Mapbox, which allows 300 requests a minute. Pricing every offer along the roads was out of reach, so offers came in two steps, and that path is still in the code. An agent first answers `quick`, from a straight-line estimate. When collection ends, the coordinator asks only the agents of the best quick offers for precise ones (`refine` in the dispatch).

The load monitor keeps a second budget for this step. A task type says what a precise offer costs and how many are allowed; for a ride that is one road route request each, 200 a minute, at most 3 agents per task. The 200 is sized for Mapbox's 300 and leaves room for the requests that riders' apps and assigned taxis make. A task's shortlist is what is left of the budget, divided by the tasks waiting for the same decision, and never more than 3. Once the budget is spent, tasks are ranked on their quick offers alone until the minute has moved on.

The coordinator consults this budget only when a task has a quick offer. With our own route server that happens when the server has not answered shortly before the dispatch is due and the taxi sends its estimate instead. A deployment that takes its routes from Mapbox or the public OSRM server runs on the two steps throughout.

![Two-step offers](hivemind_project_summary/10_two_step_offers.svg)

*Figure 10. A ride's offers in two steps, as they run with a rationed route service.*

**On the agent's side** the SDK does the bookkeeping. It follows the feeds from the agent's profile, ignores dispatches that do not name the agent, calls `onDispatch`, writes the answer before the deadline, and replaces an earlier answer for the same task. When the agent wins a task it declines its other open ones. A decline counts as an answer, so those tasks can close early; a withdrawal (a deleted offer) does not.

**On the coordinator's side** an offer counts only if it comes from a named, eligible agent before `respondBy`. An offer change that cannot be stored is retried while it can still matter (ADR-009).

**Who learns what.** Agents see the coarsened request and who else was asked. They never see the requester, the exact places or each other's offers. When the task is assigned, the dispatch names the winner (ADR-018), which saved every losing agent a failed attempt to open the task space.

## 9. How offers are ranked

A task type names its scoring criteria. A ride has three:

| Feature | Weight | Better |
| --- | --- | --- |
| time until pickup | 50 % | lower, on top of a baseline of 20 minutes |
| price | 40 % | lower |
| trip time | 10 % | lower |

Each value counts in proportion to the best value among the task's offers (ADR-021). For a lower-is-better feature the goodness is `best / value`: 1 for the best offer, one half for a value twice as bad. The weighted goodness, scaled to 0 to 1000, is the score. This is simple additive weighting with a linear scale (Hwang and Yoon, 1981).

We started with min-max scaling, where the best value took a criterion's whole weight and the worst none, however close they were. That let 47 cents on a 22 dollar fare count almost as much as 26 minutes of waiting. With proportions, a fare 2 % higher loses 2 % of the price's weight. The baseline on the pickup time is there because times start near zero: a pickup in 30 seconds is not four times as good as one in two minutes.

![Scoring](hivemind_project_summary/11_scoring.svg)

*Figure 11. Left: goodness of a pickup time against a best offer of 30 seconds, with and without the baseline. Right: the example above under both scalings.*

### Assignment rounds: a batch of tasks matched together

Ranking each task alone gives the nearest taxi to whoever asked first, and two riders who want the same taxi collide. So the coordinator assigns in rounds (ADR-012), every 10 seconds at clock-aligned times. A round takes every auto-mode task of a task type whose collection has ended and decides them as one batch. Choose-mode tasks come after it, and their options leave out the agents the batch took.

![Assignment rounds](hivemind_project_summary/12_assignment_rounds.svg)

*Figure 12. The same four offers assigned one task at a time and in one round.*

The batch is an assignment problem (`services/matching_service/round_assignment.ts`). Tasks are rows. Columns are the agents that made an offer in the round, plus one way out per task that stands for "no agent". Each cell holds a cost:

- An offer costs `1 - score / 1000`. The score is the one from the task's own ranking, each offer against the best offer of its own task, so a task whose offers are all far away still gets its nearest (ADR-021).
- A fallback offer costs more on top. That is a quick offer from an agent that was not asked for a precise one (ADR-013).
- The way out costs more than all offers of any plan together.

The costs are stacked so that three goals decide in order: serve as many tasks as possible, then use as few fallback offers as possible, then take the plan whose scores add up highest. An agent therefore goes where it is the better offer by the wider margin. Plans that score the same keep the order in which each task ranked its own offers.

### The Hungarian algorithm

The cheapest plan is found exactly, with the Hungarian algorithm (Kuhn 1955, Munkres 1957) in its form with potentials. It adds the tasks one at a time. Every row and every column carries a number, its potential, and an offer is tight when its cost equals the two potentials added up. A new task looks along tight offers first. If the agent it reaches is taken, the search goes on from the task that holds that agent, and the potentials shift by the smallest gap to a column not yet reached, until the search arrives at a free one. Then the plan is flipped along that path: the new task gets an agent, and tasks placed earlier may move to another. That move is what ranking one task at a time cannot do.

![The Hungarian algorithm on three riders](hivemind_project_summary/13_hungarian.svg)

*Figure 13. A round of three tasks: its costs, the plan after each rider joins, and what the plan gains over the order of asking.*

In Figure 13, rider 2 joins and also wants taxi 1. Giving it taxi 1 and moving rider 1 to taxi 2 costs 0.10; leaving rider 1 in place would cost rider 2 0.30. Rider 3 then takes taxi 3 for 0.06. Together the plan scores 2,840, where the order of asking reaches 2,640.

The work grows with the number of tasks squared times the number of columns. 200 tasks and 200 agents take a few milliseconds, which is nothing next to a round of 10 seconds.

## 10. Rules that keep it correct

- **Stored first, then published** (ADR-007). Every phase change is saved before any record is written, and a failed write is retried with growing delays, also after a restart. So every write must be repeatable.
- **One task per agent** (ADR-008). The last step before assigning checks that the agent is free and reserves it, with no pause in between.
- **An agent that does not start loses the task** (ADR-010). No progress within 60 seconds of the assignment: the task fails and the agent is free again.
- **An agent that reports itself available has dropped its task** (ADR-024). This catches a taxi that restarted mid-ride.
- **Signed assignments.** ES256 over the assignment's canonical encoding. An agent acts only on a signature from a coordinator it trusts.
- **A protocol observer** reads every space as the coordinator does and checks the rules from outside: the right role wrote each record, no agent holds two tasks, dispatches were closed. What breaks a rule is logged as an anomaly. The demo page shows this log.

## 11. The demo

`npm run demo` starts the whole network: feed owners with three overlapping public zones and a private campus zone in San Diego, three operators with their fleets, and a rider. It runs in one process on the simulated network, on a local PDS, or on a server.

- **The runner** (`demo/autonomous_taxi/run_demo.ts`) plays every participant except the coordinator, each with an account of its own. The taxis are real SDK agents with a simulated vehicle behind them: they cruise, drive along real roads, price each offer from the route, and report progress.
- **The page** (`view/`) shows the map with zones and taxis, the ride as the rider's app sees it next to what only the coordinator sees, the feeds, the operators with a billing view, and an Info tab with two charts of how recent requests went and every message type.
- **Scale.** `--taxis` and `--crowd` add taxis and simulated riders. The server runs 400 taxis and 120 riders.
- **Several people at once.** Each person signs in and gets a rider account of their own. With two or more present the crowd pauses and the speed is fixed at 5x.
- **Speed.** The simulation runs at 1x to 20x. The coordinator's rounds and answer windows stretch with it (ADR-020), so offers of one round count in the same simulated seconds.
- **Sessions.** Records stay on the PDS, which production needs. The demo clears its riders' requests when the runner starts and reads only its own session (ADR-026).

### Routes: from Mapbox to a server of our own

The taxis need a route for three things: the distance and time of a ride, for an offer; the way of the ride they are assigned; and a round to drive while free. At first the routes came from Mapbox's Directions API, or from the public OSRM server of FOSSGIS when no token was set. Both ration their answers: Mapbox 300 requests a minute, FOSSGIS one a second. The demo was built around that ration. Requests waited in one line, offers came in two steps so that only three taxis per ride asked, and all free taxis together got 60 rounds per run.

What the ration cost, measured in simulated runs (ADR-023):

- **The requests come in bursts.** A round's rides ask for their precise offers together, and each has one second for the answer. At Mapbox's pace 31 % of the precise offers at 100 taxis, and 50 % at 300, were not answered in time and went out as the estimate again.
- **The offers were less true.** The ride time in the winning offer missed the time then driven by 124 s (21 %) at 100 taxis and by 228 s (34 %) at 300. The fare is priced from it.
- **The quota was someone else's.** A demo with 100 taxis uses up a free Mapbox account's 10,000 requests a month in about two hours.

OSRM is the open-source route engine on OpenStreetMap's roads. Running it on the server takes the ration away.

![Routes before and now](hivemind_project_summary/14_routes.svg)

*Figure 14. An offer's path with a rationed route service and with our own, and what changed in the simulated runs.*

**How it is implemented.**

- The route client is `demo/autonomous_taxi/simulation/road_routes.ts`. `DemoConfig.roadRouting` lists the services in order: our own OSRM where `HIVEMIND_OSRM_URL` names it, then Mapbox if a token is set, then FOSSGIS. OSRM takes the request and gives the answer the demo already spoke, so there is no new code path and no new package.
- Our own server is marked `unmetered`, and nothing is rationed for it. A taxi asked for an offer asks the server at once and answers precisely. If the server has not answered shortly before the dispatch is due, the taxi sends its estimate and the two steps of section 8 follow.
- An offer asks for meters and seconds only: about 1 KB where the whole way took 6 KB. The way itself is asked for when the ride is assigned.
- At most 32 requests are in flight. A request that is no longer needed is never sent, and one whose connection was closed under it is sent once more.
- Free taxis get a round whenever they need one, and keep cruising while several people share the page.

**How it is deployed.**

1. `deploy/prepare_osrm.sh` downloads San Diego County's roads from OpenStreetMap (about 90 MB) and prepares them with OSRM's own tools, car profile and MLD algorithm, into `deploy/data/osrm`. New files are built beside the ones in use and swapped in at the end.
2. `COMPOSE_PROFILES=osrm` in `deploy/.env` adds the `osrm` service to every `docker compose` command. It runs `osrm-routed` on those files, mounted read-only, and is reachable only from the other containers. `OSRM_IMAGE` pins a release.
3. `HIVEMIND_OSRM_URL=http://osrm:5000` in `demo.env`, and the runner started again.

Without the variable nothing changes. Mapbox and FOSSGIS stay for a demo without Docker, or one that wants live traffic, which OSRM does not have.

**What it gave.** The server needs 200 MB of memory and answers a taxi's offer in 2.4 ms, about 850 a second where Mapbox allows 5. In the same simulated runs every offer was priced along the roads, 2,012 of 2,012 and 5,474 of 5,474. The ride time in the winning offer missed by 40 s (8 %) at 100 taxis and 46 s (9 %) at 300. A ride also takes fewer records, because no taxi is asked twice: 3.3 dispatch writes where there were 4.9, and 20.7 offers where there were 23.7.

What the demo stands in for: there is no payment service, so operators are active as soon as they register; feed owners cannot set scoring weights yet; and the rider's app is a simulated one the page drives.

## 12. Deployment

The demo runs on one server (six cores, 32 GB) with Docker Compose: Caddy for HTTPS, the PDS, a PLC directory of our own, the coordinator, the demo runner and the page, plus an OSRM route server. `deploy/_deploy.md` is the step-by-step guide and `README.md` the map of settings.

- **Identities.** Every account registers a `did:plc`. The deployment works with the public directory, `plc.directory`, and ran on it at first. We host a directory of our own because the demo's accounts are temporary: taxis, crowd riders and a rider for each person who signs in, made by the thousand and thrown away. Identities like that do not belong in the public directory, and its limits say so: it refused our server after about 280 new accounts in a few minutes. Our directory lies over the public one. New identities are registered here; older ones, the coordinator's among them, are still looked up there. `deploy/use_plc.sh own | public` switches between the two, and a deployment whose accounts should be part of the public network stays on `plc.directory` (ADR-025).
- **Cores.** The PDS, the coordinator and the runner are each one Node process. On the server each has a physical core to itself.
- **Open files.** A PDS holds about three files per open account database. Docker's default of 1,024 was too few; the services now get 65,536.

![The demo server](hivemind_project_summary/15_deployment.svg)

*Figure 15. The services of the deployment and the cores they are pinned to (`deploy/docker-compose.cpus.yml`).*

**What one server carries.** After all of this, 400 taxis and 120 riders ran steadily, with the PDS using about one full thread at 20x speed. At 2,000 and 1,200 the PDS and the runner were both at their limit and most requests failed. A PDS is one process on one thread, and so is the runner, which simulates every participant. `docs/Load_Test.md` has the measurements. It numbers the first performance changes PR 1 to PR 5: the public beta with polling, following spaces by push, pre-filtered dispatch, native cryptography with only the winner opening the task space, and account databases the PDS keeps open with prepared statements.

![Load test results](hivemind_project_summary/16_load.svg)

*Figure 16. What each change did, on a two-core development machine. Top left: the PDS’s share of a core at the smallest size. Top right: how long a rider waits, before and after the last change. Bottom: the PDS’s CPU time by kind of work.*

The work did not stop at PR 5. What came after it:

| Change | What it did |
| --- | --- |
| Stores and rounds keep their pace (ADR-022) | With 20,000 ended tasks, finding the open ones takes 3 ms where it took 271 ms; an in-memory `put` 0.08 ms where it took 16 ms. Neither grows with the tasks that have ended. |
| A route server of our own (ADR-023, section 11) | Every offer is priced along the roads at once and no taxi is asked twice: 3.3 dispatch writes a ride where there were 4.7, and 1,014 calls a minute where there were 1,150 (40 taxis, 20 riders). The ride time in the winning offer misses the time driven by 8 % where it missed by 21 % (100 taxis). |
| Smaller route requests | An offer asks for meters and seconds only: about 1 KB where the whole way took 6 KB. |
| A core for each process | The PDS, the coordinator and the runner are pinned to a physical core each on the six-core server (`deploy/docker-compose.cpus.yml`). |
| Open files | The PDS stopped answering at Docker's limit of 1,024 open files. The Node services now get 65,536. |
| Accounts in minutes (ADR-025) | With our own PLC directory the server registered 2,680 accounts in about ten minutes. |
| The protocol log reads its own session (#99, ADR-026) | The runner's observer had followed the task space of every earlier request and held up to 26,000 connections open. It now follows only the tasks of its session. |

These were not measured as one series like the first five, so there is no chart for them. Their sum is what the server runs today.

## 13. CI/CD and git automation

**Branches.** Work happens on short-lived branches named `<type>/<description>` and reaches `develop` through a pull request. `develop` goes to `main` as a release, also through a pull request. Commit messages follow one format (`docs/Commit_and_Branching_Convention.md`).

![Branches and releases](hivemind_project_summary/17_branches.svg)

*Figure 17. The branch model, with the two releases.*

**The pipeline** is one GitHub Actions workflow (`.github/workflows/ci.yml`) that runs on every pull request into `develop` or `main` and on every push to them:

| Job | What it does |
| --- | --- |
| Check | `npm run check`: Biome lint and format |
| Build and test | `npm test`: builds in a temporary folder and runs all tests, including one ride end to end on in-process PDSes |
| Build the view | installs and builds the Next.js page |
| Build image | builds the three Docker images (PDS, coordinator, page) |
| Deploy to the demo server | only on a push to `develop`, and only if the four above passed |

![CI and continuous deployment](hivemind_project_summary/18_cicd.svg)

*Figure 18. The path of a change, from a branch to the running demo.*

The tests need no secrets and no internet: they start their own PDS and PLC directory and make their own keys. Runs on a pull request are cancelled when a newer commit arrives; runs on `develop` are not, so no deploy is cut off.

**Continuous deployment.** The deploy job logs in to the server with a key that may run exactly one command, `hivemind-deploy`, and passes it the commit hash. The script (`deploy/ci_deploy.sh`, installed outside the repository so a commit cannot change how it deploys):

1. checks that the commit is on `develop` and waits for any deploy still running,
2. checks it out, builds the images and restarts what changed,
3. waits up to three minutes for the PDS, the coordinator, the page and the runner to answer,
4. deploys the previous commit again if anything failed, and fails the job.

The key, the server's address and its host key are secrets of a GitHub environment named `demo`. A branch can be deployed by hand before it is merged, which is how larger changes were tried on the server first.

**Review.** The convention asks for a teammate's review before a merge. CodeRabbit, a review bot installed on the repository, also comments on pull requests; some of its findings became pull requests of their own (#88).

## 14. The decisions

All 26 are in `docs/ADR.md` with their context and consequences. In one line each:

| ADR | Decision |
| --- | --- |
| 001 | Pin every atproto package to one Spaces alpha snapshot, so an upstream change cannot break us unnoticed |
| 002 | Lexicons live under `com.hivemind-network.*`, the domain we own; internal ones under `internal.hivemind.*` |
| 003 | `core/` holds definitions and interfaces; services and the SDK import from it |
| 004 | `core/` is what Hivemind runs and owns; `services/` is what can be swapped |
| 005 | Two intake spaces, one for requests and one for offers, both read by the coordinator only |
| 006 | The coordinator's two DID entries are published and checked at startup |
| 007 | Task writes are stored first and retried until they succeed |
| 008 | An agent holds at most one active task; check and reservation happen in one step |
| 009 | An offer change is retried while it can still count |
| 010 | An assigned task fails when its agent does not start within 60 s |
| 011 | The demo's coordinator is a `did:plc` on our PDS; `did:web` is for production |
| 012 | Tasks are assigned in rounds, matched together |
| 013 | Two-step offers: quick first, precise only from the best, within a budget |
| 014 | A feed can require that a whole task lies inside it |
| 015 | Move from the Spaces alpha to the public beta of 2026-12-04 |
| 016 | Follow spaces by push, with one registration and one read per process |
| 017 | Pre-filtered dispatch: ask the best-placed agents first, in widening batches |
| 018 | A closed dispatch names the winner, so only the winner opens the task space |
| 019 | The demo's accounts can live on a PDS of their own |
| 020 | The coordinator's timings follow a simulation's speed |
| 021 | Offers are scored in proportion to the best offer, not min-max |
| 022 | The coordinator's stores do not slow down as ended tasks pile up |
| 023 | The demo can take its routes from an OSRM server of our own |
| 024 | An assigned agent that reports itself available has dropped its task |
| 025 | The deployment can register identities at a PLC directory of its own |
| 026 | Records stay on the PDS; the demo clears its requests between sessions |

## 15. From the prototype to this version

The prototype proved the idea in one process: a simulated atproto network, a coordinator, an SDK and a map, started with one command. It simulated the Spaces alpha instead of running it. Its summary ends with a list of known leaks and a plan to rebuild from scratch with every interface fixed first. We followed that plan.

| | Prototype | This version |
| --- | --- | --- |
| Network | simulated in one process | real PDS, PLC directory and firehose; the simulation remains for tests, behind the same gateway interface |
| atproto | Spaces alpha, simulated | Spaces public beta, pinned and running |
| Intake | one space for requests and offers | two, so answers do not mix with requests (ADR-005) |
| Who is asked | every eligible agent | the best-placed ones, in widening batches (ADR-017) |
| What agents see | the exact pickup and destination | places rounded to about 500 m; the exact request only in the assignment |
| Task ID | contained the requester's DID | 128 random bits chosen by the requester |
| Dispatches | never deleted | closed by naming the winner, deleted when the task ends |
| Ranking | min-max scaling, one task at a time | proportion to the best offer; rounds matched with the Hungarian algorithm |
| Public records | profile, declaration, subscription, certification | profile and declaration; registration and enrollment go through the coordinator's API |
| Storage | in memory | SQLite, written before every answer; tasks survive a restart |
| Restarts and failed writes | state was lost with the process | stored-then-published writes, retries, start and abandon windows |
| Namespace | `network.hivemind.*`, a placeholder | `com.hivemind-network.*` |
| Deployment | none | one server, HTTPS, continuous deployment with rollback |
| Scale | not measured | 400 taxis and 120 riders on one server, several people at once |

![Timeline](hivemind_project_summary/19_timeline.svg)

*Figure 19. The project from the first convention to release 1.1.*

**How we got there**, by the dates the work was merged:

- **Mid November.** The convention for commits and branches. atproto frozen at one alpha snapshot. The gateway interface, with a simulated and a real implementation behind one contract test. The style sheet, and the split into `core/`, `services/` and the SDK.
- **Late November.** The parts, built in parallel against the fixed interfaces: request intake, task spaces and assignment, offer ranking, routing by coverage, the path of offers from feeds to the coordinator, operator registration, the requester's task handle, the attestation verifier. CI arrived with the first of them.
- **End of November.** The first ride in simulation, streamed to a map. Then the bug that shaped a rule: two requests whose best offer came from the same taxi, fixed by reserving the agent in the same step that checks it (ADR-008).
- **Early December.** The local and the deployed network, an end-to-end test, the demo server and continuous deployment.
- **7 December.** Rides along real roads. Assignment rounds, two-step offers and whole-task feeds. The move to the Spaces public beta. Then a performance pass after the first load tests: push instead of polling, pre-filtered dispatch, native cryptography, cheaper SQLite use on the PDS.
- **8 December.** Several people on the page at once. Scoring against the best offer. Our own OSRM server. Taxis that restart are freed.
- **9 December.** Release 1.0, then the PLC directory of our own, the open-files limit, a larger load test on the server, and the rule that the demo cleans up after itself. Release 1.1.

## 16. What is open

- **Payment.** The coordinator has billing rules and waits for payment events, but no payment service exists. The coordinator's pricing (a monthly fee per agent) and the demo page's (2 % of each fare) are two different models; one has to be chosen.
- **Scoring weights for feed owners.** The scoring code handles them; a feed declaration cannot carry them yet.
- **Scale beyond one PDS.** One PDS process and one runner process are the ceiling. The next step is to spread accounts over several PDS processes and to cap how many connections the runner opens at once.
- **Retention.** Nothing deletes a request after its task ends. Production needs a rule for how long records are kept and who may ask for their removal (ADR-026).
- **Privacy.** Spaces control access; they do not encrypt. The PDS operator and Hivemind can read what is in them.
- **Production identity.** The demo's coordinator is a `did:plc`. Production is planned as `did:web:hivemind-network.com` (ADR-006).
- **Agent-to-agent communication** is not part of the protocol yet.

## 17. Where to find things

| For | Read |
| --- | --- |
| running it, settings, logs | `README.md` |
| setting up a server | `deploy/_deploy.md` |
| why something is the way it is | `docs/ADR.md` |
| a task's phases and rules | `core/protocol/interfaces/external/task_lifecycle.md` |
| message types | `core/protocol/type_definition/msg_types/_msg_types.md` |
| the coordinator | `core/coordinator/_coordinator.md` |
| the path of an offer | `docs/offer_routing.md` |
| ranking and rounds | `services/matching_service/_matching_service.md` |
| the SDK | `hivemind_sdk/_hivemind_sdk.md` |
| the demo | `demo/autonomous_taxi/_autonomous_taxi.md`, `view/_view.md` |
| measurements | `docs/Load_Test.md` |
| the business case | `docs/Business_Case.md` |
| how code and docs are written | `docs/style/style_sheet.md` |
