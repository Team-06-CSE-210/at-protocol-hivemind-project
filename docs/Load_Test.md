# Load test of the taxi demo

How the demo behaves with many taxis and riders, measured in December 2026 with `scripts/load/` (`scripts/_scripts.md`), and what that means for the demo server (4 cores, 8 GB). The numbers hold for the code of PR 4 (perf/demo-at-scale); run the test again after a change to the protocol, the SDK or the PDS.

## How it was measured

- `scripts/load/run_pds.sh <label> <taxis> <riders> 180`: the local PDS (`npm run pds:local`), the coordinator and the load driver as three processes, as on the server; with `LOAD_DEMO_PDS=1` the taxis and riders live on a second PDS, a fourth process (ADR-019). The driver does the demo runner's work (participants, protocol log in words, coordinator view, event stream with one page) with the demo's crowd of riders (`demo/autonomous_taxi/crowd.ts`), who pause 30 s between rides at the fleet's time scale (10×). Routes come from a stand-in that answers at once, so no route service's limit plays a part.
- Where taxis and riders are: the added taxis and the riders spread over the zones by `demo/autonomous_taxi/config/spawn_zones.json` (taxis 5/8 San Diego County, 2/8 central San Diego, 1/8 downtown; riders 2/5, 2/5, 1/5), each at a uniform random point of its zone. Runs before that change (the history below) put each copy and ride in one of the nested zones at random, so two thirds landed in the city.
- Each run: setup, then 180 s of rides. CPU and memory of each process every 5 s, every call by method, space and collection (`fetch_meter.ts`), and the time from each request to each step of its task, from the coordinator's protocol log. `load_summary.ts` sums a run.
- On a 2-core machine, so the processes share two cores; on the server the PDS gets a core to itself. **The demo server's core is about three times slower** for this work: a P-256 key exchange in JavaScript (`@noble/curves`) takes 2.9 to 3.3 ms here and 9.1 ms there. Runs with the CPU profiler on (`LOAD_PROFILE=1`) cost the PDS about a tenth; they are marked below.
- `HIVEMIND_NATIVE_CRYPTO=0` runs every process with `@atproto/crypto`'s JavaScript, as before the last commit of PR 4 (`core/protocol/communication/native_crypto.ts`).
- Once the PDS is at its core, runs of the same code differ by a quarter or more: at 200 taxis and 150 riders, three runs of one version got 18% to 29% of requests a taxi. Compare rows of that size with care.

## Results

PR 4 as it is, taxis and riders spread by `spawn_zones.json`:

| Taxis, riders | Version | Requests | Got a taxi | Of those with an offer | Completed | Call for offers out (median) | Offers collected (median) | Rider sees the taxi (median) | PDS cores | Calls a minute |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 40, 20 | PR 4 | 53 | 60% | 97% | 20 | 0.1 s | 7.7 s | 8.4 s | 0.30 | 2,342 |
| 100, 75 | PR 4, crypto in JavaScript | 129 | 49% | 68% | 40 | 1.5 s | 48.9 s | 54.4 s | 0.89 | 5,130 |
| 100, 75 | PR 4 | 149 | 77% | 90% | 72 | 0.4 s | 22.2 s | 26.2 s | 0.79 | 7,286 |
| 200, 150 | PR 4, crypto in JavaScript | 207 | 15% | 20% | 2 | 3.2 s | 61.6 s | 112.4 s | 0.86 | 6,842 |
| 200, 150 | PR 4 | 210 | 65% | 70% | 10 | 1.5 s | 65.9 s | 104.9 s | 0.86 | 7,697 |
| 200, 150 | PR 4, two PDSes | 236 | 69% | 74% | 101 | 1.3 s | 40.0 s | 57.6 s | 0.69 + 0.59 | 9,833 |

"Got a taxi" counts requests assigned within the run; "of those with an offer" leaves out the rides no taxi could reach (riders far out in the county, beyond every taxi's pickup distance, at any load). Rides take about two minutes, so only those that start early complete within a run. Offers are collected for at least one and a half assignment rounds (15 s) by design (ADR-017). Two PDSes ran four processes on two cores here; on the server each PDS has a core of its own.

What each change of PR 4 did, measured on this machine with the earlier spread:

| Taxis, riders | Version | Runs | Got a taxi | Of those with an offer | Completed | Offers collected (median) | Rider sees the taxi (median) | PDS cores |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100, 75 | Crowd, parallel setup, rider back-off | 1 | 46% | 69% | 26 | 52.7 s | 58.9 s | 0.90 |
| 100, 75 | + only the winner opens the task space (ADR-018), taxis keep moving | 2 | 47–51% | 71–72% | 26–42 | 39.8–44.4 s | 48.8–55.4 s | 0.88 |
| 100, 75 | + native crypto | 1 | 62% | 83% | 59 | 27.7 s | 30.1 s | 0.83 |
| 200, 150 | Crowd, parallel setup, rider back-off | 2 | 25–30% | 29–35% | 0–1 | 57.9–68.2 s | 61.2–113.1 s | 0.85 |
| 200, 150 | + ADR-018, taxis keep moving | 3 | 18–29% | 22–35% | 0–1 | 61.0–95.9 s | 65.5–113.8 s | 0.84 |
| 200, 150 | + native crypto | 2 | 45–58% | 56–68% | 6–13 | 67.0–67.4 s | 86.2–112.3 s | 0.85 |
| 200, 150 | + native crypto, two PDSes | 1 | 73% | 80% | 34 | 78.5 s | 94.3 s | 0.73 + 0.53 |

ADR-018 shows in the calls rather than in the rides: the calls for task spaces and their members fell from 7.8 to 2.5 per request (`createSpace` that failed as existing, `putMembers`), and losing taxis no longer ask for the task space. Its effect on the rides is within the runs' spread.

History, before PR 4 (the PR 1 to PR 3 runs profiled):

| Taxis, riders | Version | Requests | Got a taxi | Of those with an offer | Call for offers out (median) | Offers collected (median) | Rider sees the taxi (median) | PDS cores | Calls a minute |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 40, 20 | PR 1, beta with polling | 40 | 0% | 0% | 8.6 s | 42.8 s | none | 0.96 | 7,667 |
| 40, 20 | PR 2, push | 47 | 51% | 92% | 0.3 s | 13.1 s | 13.3 s | 0.72 | 3,317 |
| 40, 20 | PR 3, pre-filter | 37 | 78% | 94% | 0.4 s | 15.0 s | 24.2 s | 0.49 | 2,277 |
| 100, 75 | PR 3 | 109 | 47% | 63% | 4.5 s | 64.8 s | 92.2 s | 0.88 | 5,545 |

Setting up 100 taxis and 75 riders took 95 s one at a time (PR 3) and 25 to 28 s eight at a time (PR 4).

The demo page, in memory, at 200 taxis and 150 riders: PR 4 sends 894 events and 2.3 MB a minute to one page (before: 36,808 events and 144 MB), and the runner's event loop is busy 13% of the time (before: 51%, with delays up to 836 ms).

## Bottlenecks

1. **The PDS is one Node process.** It runs on one core however many the server has. Here it is at that core from 100 taxis and 75 riders on; on the demo server, with a core about three times slower, from about a third of that. At 200/150 on one PDS the waits pass the deadlines: offers come too late, and rides that were assigned fail to start (46 of 210 in the last run, ADR-010).
2. **SQLite, now the largest part** (46% of the PDS's CPU at 100/75, profiled): the PDS opens each account's database for every request, prepares its statements and closes it again (`@atproto/pds`). Not ours to change; an upstream issue or a pool of open databases would be the next step.
3. **Signatures and key exchange.** In JavaScript they were 42% of the PDS's CPU (100/75, profiled): every space read and write derives a key by P-256 key exchange (`@atproto/space`, `kem.js`), every token is signed with the account's secp256k1 key and checked, and the coordinator and the runner spend most of their CPU on the same key exchange for their reads. Native crypto (`native_crypto.ts`) brings them to 12%; what is left is mostly signing, which stays in JavaScript.
4. **Riders waiting for their task space.** A rider tries to open its task space until the coordinator has created it (from 250 ms, doubling to 4 s). In a run that logged every refusal (200/150), 85% of the refused authorizations were riders: they waited 16 s at the median, because the coordinator, behind an overloaded PDS, saw their requests late. 12% were taxis that answered a task that then ended without an assignment, whose dispatch is deleted without a name (ADR-018). Both shrink with the PDS's load: at 100/75 native crypto cut the refusals per request from 8.8 to 3.7.
5. **Offers.** Each candidate a dispatch names writes an answer, 20 a batch, more as the search widens: about 1,300 writes a minute at 200/150. The candidate budget (`candidateBudgetPerMinute`, 1,200) is above what one PDS takes along with everything else.
6. **Status reports.** 200 taxis every 30 s: about 400 writes a minute, whether or not anything changed.

Memory is not a limit: at 200/150 the PDS used 1.2 GB, the coordinator 0.5 GB and the runner 0.8 GB.

## Prognosis for the demo server

On this machine one PDS carries about 100 taxis and 75 riders with the call for offers out in under half a second, and two PDSes about 200 and 150 (above, while sharing two cores with the coordinator and the runner). The demo server's core is about three times slower, so it carries about a third of that per PDS, provided the native crypto is as much slower there as the JavaScript (`node -e` below measures it):

| Setup | On this machine | On the demo server (core about 3× slower) |
| --- | --- | --- |
| One PDS, crypto in JavaScript | 40 taxis, 20 riders | about 15 taxis, 10 riders |
| One PDS, PR 4 | 100, 75 | 35 to 40 taxis, 25 riders |
| Two PDSes, PR 4 | 200, 150 | 60 to 80 taxis, 45 to 60 riders |
| Two PDSes, PR 4, on a server with cores as fast as this machine's | | 200, 150 |

A faster core helps every part at once; more cores help only as more PDSes (ADR-019), because each PDS uses one. To compare servers, run the same two measurements on each, in the repository's folder:

    node -e 'const {p256}=require("@noble/curves/p256");const a=p256.utils.randomPrivateKey(),b=p256.getPublicKey(p256.utils.randomPrivateKey());let t=performance.now();for(let i=0;i<200;i++)p256.getSharedSecret(a,b);console.log((performance.now()-t)/200,"ms")'
    node -e 'const c=require("node:crypto");const a=c.createECDH("prime256v1");a.generateKeys();const b=c.createECDH("prime256v1").generateKeys();let t=performance.now();for(let i=0;i<2000;i++)a.computeSecret(b);console.log((performance.now()-t)/2,"µs")'

Here the first prints about 3 ms and the second about 100 µs; the demo server printed 9.1 ms for the first.

Routes are the other limit at that size: about 50 rides a minute ask the route service for up to three precise offers and the ride itself, close to 200 requests a minute, and putting 200 added taxis on the roads takes one request each, more where the first road found is too far. FOSSGIS's OSRM allows 60 a minute, so most offers would be straight-line estimates. Mapbox allows 300 a minute, but an account without a payment method stops at 10,000 Directions requests a month (Mapbox's sign-up guide), less than an hour at that rate, and beyond its free tier every request is billed. A self-hosted OSRM with a San Diego County extract needs well under 1 GB.

## What would help next

1. A faster core for the PDS: a dedicated vCPU of a current generation, compared with the two measurements above. Every part of the PDS gains from it.
2. Two PDSes on the server (ADR-019, `deploy/_deploy.md`), once the demo grows past one PDS.
3. Upstream (`@atproto/pds` 0.6.4, `@atproto/space` 0.1.0): open account databases kept for a while instead of per request, and native crypto, so `native_crypto.ts` can go.
4. Riders learning that their task space is open without asking again and again, for example from a notification; and closing the dispatches of a task that ends without an assignment with an outcome, so its candidates need not look (ADR-018).
5. Status reports every 60 s at the fleet's time scale, or only when the coarse position or the busy state changed, with a longer heartbeat; a candidate budget matched to the PDS (`candidateBudgetPerMinute`).
