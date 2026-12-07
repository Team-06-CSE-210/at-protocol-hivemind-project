# Load test of the taxi demo

How the demo behaves with many taxis and riders on one PDS, measured in December 2026 with `scripts/load/` (`scripts/_scripts.md`), and what that means for the demo server (4 cores, 8 GB). The numbers hold for the code of PR 4 (perf/demo-at-scale); run the test again after a change to the protocol, the SDK or the PDS.

## How it was measured

- `scripts/load/run_pds.sh <label> <taxis> <riders> 180`: the local PDS (`npm run pds:local`), the coordinator and the load driver as three processes, as on the server. The driver does the demo runner's work (participants, protocol log in words, coordinator view, event stream with one page) with the demo's crowd of riders (`demo/autonomous_taxi/crowd.ts`), who pause 30 s between rides at the fleet's time scale (10×). Routes come from a stand-in that answers at once, so no route service's limit plays a part.
- Each run: setup, then 180 s of rides. CPU and memory of each process every 5 s, every call by method, space and collection (`fetch_meter.ts`), and the time from each request to each step of its task, from the coordinator's protocol log. `load_summary.ts` sums a run.
- On a 2-core machine, so the three processes share two cores; on the server the PDS gets a core to itself, about a tenth more than here. Runs with the CPU profiler on (`LOAD_PROFILE=1`) cost the PDS about a tenth too; they are marked below.
- The demo page's own cost was measured with the driver alone on the in-memory network (`--network memory`).

## Results

| Size (taxis, riders) | Version | Requests | Got a taxi | Call for offers out (median) | Offers collected (median) | Rider sees the taxi (median) | PDS cores | Calls a minute |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 40, 20 | PR 1, beta with polling (profiled) | 40 | 0% | 8.6 s | 42.8 s | none | 0.96 | 7,667 |
| 40, 20 | PR 2, push (profiled) | 47 | 51% | 0.3 s | 13.1 s | 13.3 s | 0.72 | 3,317 |
| 40, 20 | PR 3, pre-filter (profiled) | 37 | 78% | 0.4 s | 15.0 s | 24.2 s | 0.49 | 2,277 |
| 100, 75 | PR 3 (profiled) | 109 | 47% | 4.5 s | 64.8 s | 92.2 s | 0.88 | 5,545 |
| 100, 75 | PR 4 | 141 | 51% | 0.9 s | 37.9 s | 41.9 s | 0.88 | 6,070 |
| 200, 150 | PR 4 without the rider back-off | 193 | 32% | 3.1 s | 61.8 s | 107.7 s | 0.87 | 8,576 |
| 200, 150 | PR 4 | 203 | 37% | 2.3 s | 65.3 s | 110.6 s | 0.87 | 7,722 |

"Got a taxi" counts requests assigned within the run; the rest found no taxi (some rides lie far out in San Diego County, beyond every taxi's pickup distance, at any load), failed or were still open. Offers are collected for at least one and a half assignment rounds (15 s) by design (ADR-017).

Setting up 100 taxis and 75 riders took 95 s one at a time (PR 3) and 28 s eight at a time (PR 4).

The demo page, in memory, at 200 taxis and 150 riders: PR 4 sends 894 events and 2.3 MB a minute to one page (before: 36,808 events and 144 MB), and the runner's event loop is busy 13% of the time (before: 51%, with delays up to 836 ms).

## Bottlenecks

1. **The PDS is one Node process.** It runs on one core however many the server has, and at 100 taxis and 75 riders it is at that core: every step of a task waits for it. At 200/150 the waits pass the offers' deadlines, taxis' answers come too late, and rides that were assigned fail to start (ADR-010).
2. **Signatures and key exchange in JavaScript.** 41% of the PDS's CPU (100/75, profiled): every space read and write derives a key by P-256 key exchange (`@atproto/space`, `kem.js`), every write loads the account's signing key, every credential is signed and checked, all in pure JavaScript (`@noble/curves`). The coordinator and the runner spend most of their CPU on the same key exchange for their reads. 31% is SQLite: the PDS opens each account's database for each request.
3. **Taxis that lost a ride ask to read its task space.** An agent learns that it lost only by being refused (ADR-016). Each try costs a delegation token and an authorization, both signed. At 200/150 these are the most frequent calls: 2,420 a minute, 1,039 of the authorizations refused, after PR 4's back-off for riders (before: 3,611 and 1,636, riders retrying every second while the coordinator, under load, took long to open their task space).
4. **Offers.** Each candidate a dispatch names writes an answer, 20 a batch, more as the search widens: 1,330 writes a minute at 200/150. The candidate budget (`candidateBudgetPerMinute`, 1,200) is above what one PDS takes along with everything else; 10 candidates and a budget of 600 did not help on their own (more searches widened).
5. **Status reports.** 200 taxis every 30 s: 394 writes a minute, whether or not anything changed.

Memory is not a limit: at 200/150 the PDS used 1.2 GB, the coordinator 0.5 GB and the runner 0.8 GB.

## Prognosis for the server

Estimates from the runs, in cores of the PDS's one thread (more than 1 means overloaded):

| Setup | Taxis, riders | PDS demand | Verdict |
| --- | --- | --- | --- |
| PR 4, one PDS | 40, 20 | about 0.45 | fits |
| PR 4, one PDS | 60, 35 | 0.65 to 0.75 | fits, little headroom |
| PR 4, one PDS | 100, 75 | 1.5 to 1.7 | overloaded |
| PR 4, one PDS | 200, 150 | 2 to 3 | overloaded |
| + losing taxis do not ask for the task space, status every 60 s | 200, 150 | 1.5 to 2.2 | overloaded |
| + a second PDS for the taxis and riders | 200, 150 | 0.8 to 1.1 each | borderline |
| + native P-256 and secp256k1 in the PDS (upstream) | 200, 150 | 0.5 to 0.7 each | fits |

A second PDS helps because writes, reads of a writer's records and delegation tokens go to the writer's own PDS; the coordinator's PDS keeps the intakes, the feeds, the task spaces and their authorizations.

Routes are the other limit at that size: about 50 rides a minute ask the route service for up to three precise offers and the ride itself, close to 200 requests a minute. FOSSGIS's OSRM allows 60, so most offers would be straight-line estimates. Mapbox allows 300 a minute, but an account without a payment method stops at 10,000 Directions requests a month (Mapbox's sign-up guide), less than an hour at that rate, and beyond its free tier every request is billed. A self-hosted OSRM with a San Diego County extract needs well under 1 GB. And `cruise.maxRounds` (60 rounds for all taxis together) leaves most of 200 taxis standing once they have driven a ride.

## What would help most

1. Tell the losing agents in the dispatch (for example the dispatch updated with its outcome before it closes), so only the winner asks for the task space. A protocol change: needs an ADR.
2. A second PDS for the demo's taxis and riders on the server.
3. Report the key exchange and signing cost to the Spaces beta (`@atproto/space` 0.1.0, `@atproto/pds` 0.6.4): Node's built-in crypto does P-256 natively.
4. Status reports every 60 s at the fleet's time scale, or only when the coarse position or busy state changed, with a longer heartbeat.
5. A candidate budget matched to the PDS (`candidateBudgetPerMinute`), once 1 to 3 are in.
