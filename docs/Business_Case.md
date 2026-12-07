# Business case and scaling assessment

An assessment written in December 2026, after the performance work of PR 1 to PR 5 (perf/fewer-sqlite): what still limits the architecture, whether it can use the cores of stronger servers and serve many task types for users worldwide, what that would cost, whether the idea still holds a business case, and what to do now so that scaling stays feasible. It is an assessment, not a decision; decisions go into `ADR.md`.

The architecture can scale, but not as it is deployed today. Everything that matters runs as a single process: one PDS, one coordinator, and one space host behind all spaces. On top of that, two design choices add protocol objects for every task. None of this is a dead end, compute per ride is tiny, and atproto itself scales by running many PDSes. The business case holds better as neutral coordination infrastructure for businesses than as a consumer robotaxi app.

## Where things stand

- **One batch:** at 60 taxis and 20 riders, PR 5 assigns the batch in 9.7 s using 12.8 CPU-seconds. develop can't complete that batch (appendix A).
- **Server CPU per assigned ride:** 0.6–0.7 CPU-seconds at 60/20 and 200/60 on the test machine. At 30/5 it is 1.3, because the two rides nobody could reach weigh more.
- **The optimization itself:** the Hungarian solver took at most 9 ms in every run. Rounds are dominated by writing assignments to the PDS.
- **PDS CPU at 100/75 (PR 5):** request handling 56%, SQLite 20%, crypto 19% (`Load_Test.md`).

## Remaining bottlenecks

1. **Single processes.**
   - The PDS uses one core.
   - The coordinator keeps agent reservations in memory and assumes it is the only coordinator process (ADR-008).
   - All spaces are anchored on one coordinator DID and hosted by its PDS, so every credential and every access check goes through that pair.
   - A bigger server does not help a single process. Today that is about 60 taxis and 45 riders per PDS on the demo server (`Load_Test.md`).
2. **Protocol objects per task.**
   - Every ride creates its own task space, with members, credentials and per-space repositories on the participants' PDSes.
   - Every candidate writes one offer per task. Offers are already the most frequent write and read: 36% of calls at 200/150.
3. **Timers, not compute, set latency.** Answer windows are 6–10 s and rounds run every 10 s. At 200/60, the last assignment took 31 s while CPU was mostly idle. That is fine for rides, but not for anything that needs sub-second responses.
4. **The solver will not stay cheap.** The Hungarian algorithm grows roughly with the cube of the round's size. It is fine at 55 tasks × 559 candidates; with thousands of tasks per round in one region, it needs splitting.
5. **Third-party PDS limits.** Bluesky's PDS instances allow each account 5,000 points of record writes per hour and 35,000 per day; a create costs 3 points, so an account can create at most 1,666 records an hour [1]. An agent hosted there that answers about 30 dispatches a minute would hit that. Whether space writes count against the same budget is not verified.
6. **Privacy and dependency.**
   - Spaces give "access control not confidentiality" [2]: whoever runs a PDS can read what its accounts wrote.
   - The public beta of Spaces has been running since 1 December 2026 [3], and its API changed between alpha and beta.

## Using multiple cores

Not inside one process, but yes with more processes. These are the sharding paths:

- **PDS:** run N PDS processes per server, each holding its own slice of accounts (for example by operator), each with its own hostname behind Caddy. This fits atproto's design: every account has its own SQLite database, because the PDS is ideally a single-tenant system [4]. ADR-019 is the two-PDS case of this.
- **Coordinator:** split it by region, so each shard owns its feeds, its tasks and its rounds. Agents that serve several regions need a shared reservation store that can reserve an agent in one atomic step.
- **Space host:** give each regional shard its own coordinator DID and PDS. Agents then check assignments against a set of keys published under the main did:web.
- **Crypto:** move it off the main thread where the calls allow. That gains at most its 19% share.

Since accounts and regions are independent, capacity should grow close to linearly with cores. That is an expectation to measure, not a result yet.

## Many task types, globally

**What already generalizes:**
- task types are lexicons plus modules;
- the matching engine can be swapped;
- feeds combine an area with task types.

**What doesn't yet:**
- **The matching model.** It assumes one agent per task, one task per agent, and picks the best offer. Pooled rides, multi-stop deliveries, time slots (charging, docks) and multi-robot tasks need other solver families behind the interface.
- **One account per machine.** With millions of robots, per-robot accounts and status writes get heavy. A fleet-level agent that answers for many vehicles cuts accounts, writes and crypto by the fleet's size, while keeping per-vehicle identity for audit. Open-RMF works this way: its dispatcher sends a bid notice to all fleet adapters, and an adapter that can take the task answers with a bid giving its cost [5].
- **One offer per candidate.** For commodity tasks, agents could publish standing terms (price and availability), so the coordinator quotes without a round trip. The current quick-then-precise offers are a first step.
- **Global deployment.**
  - Regional coordinators close to users, with data residency.
  - Agent and feed discovery through a filtered sync consumer instead of following every PDS's event stream (the firehose) directly.
  - A rider whose PDS is on another continent adds a few hundred milliseconds, which is acceptable at this timescale.

## Is it economical?

**Compute is not the constraint.**
- **Per ride.** Take the worst case (1.3 server CPU-seconds per ride on the test machine) on the demo server's 3× slower core, run at half load. That comes to about €0.06 per 1,000 rides, at Hetzner's current price of €43.49 a month for a CCX13 with 2 dedicated vCPUs [6]. The price of $0.002 per assignment beyond the quota (`DEFAULT_BILLING_CONFIG` in `core/coordinator/config/billing_config.ts`) is $2 per 1,000, so compute would be about 3% of it.
- **At global scale (illustration).** Uber's 40 million daily trips [7] would need roughly 1,200–3,500 such cores, if the work shards cleanly. That is about €25–76k a month of CPU.

Not measured: storage per ride, network, and the extra cost of running a redundant, always-available service. The real cost drivers would be engineering and 24/7 operation of a service that controls physical machines.

## Business case

- **Consumer robotaxi hailing is weak head-on.** Uber is positioning itself as the distribution platform for autonomous vehicles: 202 million monthly active users, 40 million daily trips, and 20 autonomous partners announced by Q2 2025 [7]. It has also launched Uber Autonomous Solutions, a division that takes on the tasks of operating a robotaxi, self-driving truck or sidewalk delivery robot business [8].
- **It holds where neutrality matters and no aggregator dominates:**
  - multi-vendor robot fleets across organizations, essentially Open-RMF's bidding at internet scale with real identity, permissions and a signed audit trail;
  - transit agencies running autonomous shuttles from several vendors;
  - infrastructure as agents: chargers, docks, elevators;
  - possibly a standard plug between autonomous-vehicle operators and aggregators, alongside Uber rather than against it.
- **Pricing.** $9 per agent per month (`DEFAULT_BILLING_CONFIG`) is very low for a robotaxi. Value-based pricing is worth revisiting.
- **Risks:**
  - Spaces' maturity, and that it is not encrypted;
  - safety and regulatory certification;
  - the chicken-and-egg problem of a two-sided market;
  - a tension between atproto's ethos that users can always leave for another provider and a business built on being the sole coordinator.

## Action steps now

These favour what is cheap to decide now and expensive to change later. Steps that change code start as an ADR or a proposal.

1. **Keep the batch benchmark as a gate.** Add it as `scripts/bench`, and track CPU-seconds, calls and bytes per ride for every PR.
2. **Remove single-process assumptions (ADR).**
   - Put agent reservations behind a store interface with an atomic reserve. Keep SQLite for now.
   - Give each task a shard key: the region of its routing point.
   - Run rounds per shard.
3. **Plan for several coordinator identities (ADR).** Regional authority DIDs, with agents checking assignments against a published key set. Prototype two shards locally.
4. **Generalize ADR-019 to N PDS processes.** Benchmark 4 PDS processes on a 4-core machine to confirm capacity grows close to linearly.
5. **Decide the task-space lifecycle.** First measure bytes and files per ride. Then delete or archive task spaces after a retention period, or test one space per requester holding a record per task.
6. **Cut offers.**
   - Tune the candidate budget per feed to its capacity.
   - Prototype standing offers for rides.
   - Add a fleet-level agent (one account, many vehicles) to the SDK.
7. **Make the solver scale.** Split rounds into connected groups of tasks that share candidates. Benchmark synthetically up to 5k tasks × 50k agents, with a faster approximate method above a size limit.
8. **Index public records through a filtered sync consumer.** Use tap, a self-hosted atproto sync consumer [9], instead of following each PDS's firehose.
9. **Prove generality with a second task type** that has a different matching shape, such as charging-slot booking or delivery robots.
10. **Before real users:**
    - encrypt request and offer payloads, and set a retention policy and GDPR roles;
    - make the coordinator database highly available;
    - re-test on the Spaces full release;
    - evaluate Go or Rust PDS implementations.
11. **Validate the business.** Talk to 3–5 potential customers (a transit agency, a robot operator, a charging operator, an aggregator's partner team) before choosing the first market and the pricing.

All numbers come from a 2-core test machine with a demo workload and taxis standing still. The global figures assume the work shards cleanly, which steps 2–4 would show.

## Appendix A: the batch measurement

Each version got the same setup: the same zones (`demo/autonomous_taxi/config/scenario.json` of PR 5), and taxis and riders at the same positions from fixed seeds, spread by the shares of `spawn_zones.json`. Idle taxis stood still, and there was no protocol log and no page. Each run started a fresh local PDS, coordinator and agents (taxis and riders) on the 2-core test machine, waited a quiet minute, then all riders asked at once, 1 s after an assignment round boundary. CPU was read from `/proc` every 50 ms; a probe in the coordinator timed each round and the solver. The benchmark ran outside the repository (step 1 proposes adding it).

Each cell: total CPU-seconds of the PDS, the coordinator and the agents · tasks assigned · seconds from the requests until the last assignment (medians where a version ran more than once):

| Version | 30 taxis, 5 riders | 60 taxis, 20 riders | 200 taxis, 60 riders |
| --- | --- | --- | --- |
| develop | 25.0 · 1 of 5 · 21.6 s | 131 · **0 of 20** · gave up after 107 s | not run |
| PR 1 | 24.3 · 1–2 of 5 · 21.1 s | 83 · **0 of 20** · 68 s | not run |
| PR 2 | 8.9 · 3 of 5 · 9.8 s | 28 · 4 of 20 · 23 s | 33 · 1 of 60 · 28 s |
| PR 3 | 9.4 · 3 of 5 · 10.1 s | 34 · 18 of 20 · 29 s | 84 · 44 of 60 · 70 s |
| PR 4 | 5.2 · 3 of 5 · 9.6 s | 21 · 18 of 20 · 20 s | 69 · 56 of 60 · 60 s |
| PR 5 | **4.4** · 3 of 5 · 9.3 s | **12.8** · 18 of 20 · 9.7 s | **43** · 49–55 of 60 · 31 s |

- develop and PR 1 were not run at 200/60, because they already fail at 60/20. Their polling keeps the PDS at 0.39 of a core with 30 idle taxis and 0.65 with 60; when the batch arrives it reaches 100%, the offers come too late, and the tasks end without one.
- In every version, 2 of the 5 and 2 of the 20 riders are out of every taxi's reach, so 3 of 5 and 18 of 20 is the most any version can assign.
- develop and PR 5 ran three times at 30/5 and 60/20, and PR 5 twice at 200/60; the other versions ran once or twice.
- At 200/60, PR 5 left 5 and then 11 county rides without a taxi, against 4 for PR 4's single run. With this few runs it is open whether that is a change in behavior or run-to-run variation.

## Sources

1. Bluesky, [Rate limits](https://docs.bsky.app/docs/advanced-guides/rate-limits).
2. atproto, [The Atproto Spaces Alpha is Live](https://atproto.com/blog/atproto-spaces-alpha) (20 August 2026), as quoted by [Stephen Downes](https://www.downes.ca/post/79684).
3. atproto, [The Spaces Public Beta is Now Live](https://atproto.com/blog/the-spaces-public-beta-is-now-live) (1 December 2026); see also [Simon Willison](https://simonwillison.net/2026/Dec/1/at-protocol-spaces/).
4. Daniel Holmgren, quoted by [Simon Willison](https://simonwillison.net/2024/Apr/23/daniel-holmgren/) (23 April 2024).
5. Open-RMF, [Tasks in RMF](https://osrf.github.io/ros2multirobotbook/task.html).
6. Hetzner, [Price adjustment](https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/) (from 15 June 2026; Germany and Finland, excluding VAT).
7. [Uber's Zoox deal latest in broad autonomous vehicle push](https://finance.yahoo.com/news/uber-zoox-deal-latest-broad-023708085.html), Yahoo Finance.
8. [Uber wants to be a Swiss Army Knife for robotaxis](https://techcrunch.com/2026/02/23/uber-autonomous-solutions-av-robotaxi-delivery-robots), TechCrunch (23 February 2026).
9. atproto, [AT Protocol Roadmap (Spring 2026)](https://atproto.com/blog/2026-spring-roadmap) (24 March 2026).
