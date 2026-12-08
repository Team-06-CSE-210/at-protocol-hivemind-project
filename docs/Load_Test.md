# Load test of the taxi demo

How the demo behaves with many taxis and riders, measured in December 2026 with `scripts/load/` (`scripts/_scripts.md`), and what that means for the demo server (4 cores, 8 GB). The numbers hold for the code of PR 5 (perf/fewer-sqlite); run the test again after a change to the protocol, the SDK or the PDS.

## How it was measured

- `scripts/load/run_pds.sh <label> <taxis> <riders> 180`: the local PDS (`npm run pds:local`), the coordinator and the load driver as three processes, as on the server; with `LOAD_DEMO_PDS=1` the taxis and riders live on a second PDS, a fourth process (ADR-019). The driver does the demo runner's work (participants, protocol log in words, coordinator view, event stream with one page) with the demo's crowd of riders (`demo/autonomous_taxi/crowd.ts`), who pause 30 s between rides at the fleet's time scale (10×). Routes come from a stand-in that answers at once, so no route service's limit plays a part.
- Where taxis and riders are: the added taxis and the riders spread over the zones by `demo/autonomous_taxi/config/spawn_zones.json` (taxis 5/8 San Diego County, 2/8 central San Diego, 1/8 downtown; riders 2/5, 2/5, 1/5), each at a uniform random point of its zone. Runs before that change (the history below) put each copy and ride in one of the nested zones at random, so two thirds landed in the city.
- Each run: setup, then 180 s of rides. CPU and memory of each process every 5 s, every call by method, space and collection (`fetch_meter.ts`), and the time from each request to each step of its task, from the coordinator's protocol log. `load_summary.ts` sums a run.
- On a 2-core machine, so the processes share two cores; on the server the PDS gets a core to itself. **The demo server's core is about three times slower** for this work: a P-256 key exchange in JavaScript (`@noble/curves`) takes 2.9 to 3.3 ms here and 9.1 ms there. Runs with the CPU profiler on (`LOAD_PROFILE=1`) cost the PDS about a tenth; they are marked below.
- `HIVEMIND_NATIVE_CRYPTO=0` runs every process with `@atproto/crypto`'s JavaScript, as before the last commit of PR 4 (`core/protocol/communication/native_crypto.ts`).
- From PR 5 on, the driver's protocol log leaves out the offer intake, as the demo runner does with a crowd: no `firstAnswer` step, and about 1,400 calls a minute fewer at 100 taxis and 75 riders by that alone.
- Once the PDS is at its core, runs of the same code differ by a quarter or more: at 200 taxis and 150 riders, three runs of one version got 18% to 29% of requests a taxi. Compare rows of that size with care.

## Results

PR 5 as it is, next to PR 4, taxis and riders spread by `spawn_zones.json`:

| Taxis, riders | Version | Requests | Got a taxi | Of those with an offer | Completed | Call for offers out (median) | Offers collected (median) | Rider sees the taxi (median) | PDS cores | Calls a minute |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 40, 20 | PR 4 | 53 | 60% | 97% | 20 | 0.1 s | 7.7 s | 8.4 s | 0.30 | 2,342 |
| 40, 20 | PR 5 | 59 | 54% | 91% | 20 | 0.0 s | 6.4 s | 6.5 s | 0.16 | 2,013 |
| 60, 45 | PR 5 | 114 | 60% | 92% | 44 | 0.0 s | 8.7 s | 7.8 s | 0.32 | 4,125 |
| 100, 75 | PR 4 | 149 | 77% | 90% | 72 | 0.4 s | 22.2 s | 26.2 s | 0.79 | 7,286 |
| 100, 75 | PR 5, account databases kept open only | 162 | 83% | 98% | 86 | 0.1 s | 9.5 s | 9.5 s | 0.58 | 7,412 |
| 100, 75 | PR 5 | 168 | 83% | 92% | 90 | 0.1 s | 8.2 s | 8.5 s | 0.43 | 6,023 |
| 200, 150 | PR 4 | 210 | 65% | 70% | 10 | 1.5 s | 65.9 s | 104.9 s | 0.86 | 7,697 |
| 200, 150 | PR 5 | 306 | 87% | 96% | 164 | 0.2 s | 17.6 s | 14.3 s | 0.70 | 9,651 |
| 200, 150 | PR 4, two PDSes | 236 | 69% | 74% | 101 | 1.3 s | 40.0 s | 57.6 s | 0.69 + 0.59 | 9,833 |
| 200, 150 | PR 5, two PDSes | 321 | 93% | 98% | 186 | 0.2 s | 10.4 s | 11.6 s | 0.47 + 0.39 | 9,896 |
| 300, 225 | PR 5 | 380 | 78% | 86% | 182 | 0.5 s | 34.5 s | 42.9 s | 0.86 | 11,794 |

"Got a taxi" counts requests assigned within the run; "of those with an offer" leaves out the rides no taxi could reach (riders far out in the county, beyond every taxi's pickup distance, at any load). Rides take about two minutes, so only those that start early complete within a run. Offers are collected for at least one and a half assignment rounds (15 s) by design (ADR-017). Two PDSes ran four processes on two cores here; on the server each PDS has a core of its own.

PR 5 makes the PDS's work per call cheaper and the calls fewer. Where the PDS's CPU went at 100 taxis and 75 riders (profiled; the PR 4 run with the earlier spread):

| | PR 4 | Account databases kept open | PR 5 |
| --- | ---: | ---: | ---: |
| PDS busy | 221.7 s | 152.3 s | 113.5 s |
| SQLite | 102.1 s, 46% | 36.9 s, 24% | 23.1 s, 20% |
| of that, preparing statements | 30.5 s | 13.3 s | 0.9 s |
| Signatures and key exchange | 26.6 s, 12% | 29.9 s, 20% | 21.9 s, 19% |
| Everything else (HTTP, request handling, records) | 86.8 s, 39% | 77.8 s, 51% | 64.1 s, 56% |
| Garbage collection | 6.2 s | 7.7 s | 4.4 s |

The calls each of the other changes of PR 5 cut, PR 4 against PR 5 at the same size:

- The runner's protocol log without the offer intake: offer intake reads from 2,565 to 1,159 a minute at 100/75, now the coordinator's alone.
- Status written on change: 235 to 157 status writes a minute at 100 taxis, 411 to 252 at 200. A cruising taxi moves more than a kilometre between looks at the demo's time scale, so most of what is left is real movement.
- The rider's first try after half a second: refused task space authorizations from 10.1 to 2.4 per request at 200/150 (2.8 to 0.7 at 100/75); with the PDS less loaded, the coordinator also sees the requests sooner.

What each change of PR 4 did, measured on this machine with the earlier spread; the last row of each size is PR 4 with the new spread and its crypto in JavaScript (`HIVEMIND_NATIVE_CRYPTO=0`):

| Taxis, riders | Version | Runs | Got a taxi | Of those with an offer | Completed | Offers collected (median) | Rider sees the taxi (median) | PDS cores |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100, 75 | Crowd, parallel setup, rider back-off | 1 | 46% | 69% | 26 | 52.7 s | 58.9 s | 0.90 |
| 100, 75 | + only the winner opens the task space (ADR-018), taxis keep moving | 2 | 47–51% | 71–72% | 26–42 | 39.8–44.4 s | 48.8–55.4 s | 0.88 |
| 100, 75 | + native crypto | 1 | 62% | 83% | 59 | 27.7 s | 30.1 s | 0.83 |
| 100, 75 | PR 4 with the new spread, crypto in JavaScript | 1 | 49% | 68% | 40 | 48.9 s | 54.4 s | 0.89 |
| 200, 150 | Crowd, parallel setup, rider back-off | 2 | 25–30% | 29–35% | 0–1 | 57.9–68.2 s | 61.2–113.1 s | 0.85 |
| 200, 150 | + ADR-018, taxis keep moving | 3 | 18–29% | 22–35% | 0–1 | 61.0–95.9 s | 65.5–113.8 s | 0.84 |
| 200, 150 | + native crypto | 2 | 45–58% | 56–68% | 6–13 | 67.0–67.4 s | 86.2–112.3 s | 0.85 |
| 200, 150 | + native crypto, two PDSes | 1 | 73% | 80% | 34 | 78.5 s | 94.3 s | 0.73 + 0.53 |
| 200, 150 | PR 4 with the new spread, crypto in JavaScript | 1 | 15% | 20% | 2 | 61.6 s | 112.4 s | 0.86 |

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

1. **The PDS is one Node process.** It runs on one core however many the server has. Here PR 5 reaches that core at about 300 taxis and 225 riders (PR 4 at 100 and 75); on the demo server, with a core about three times slower, at about 60 taxis and 45 riders (Prognosis). Past it the waits grow toward the deadlines: at 300/225 offers were collected after 34 s at the median, and the rider saw the taxi after 43 s.
2. **The PDS's own request handling** is now the largest part (56% of its CPU at 100/75, profiled): HTTP, parsing and checking records, promises. It shrinks only with fewer calls.
3. **Offers**, the most frequent write: each candidate a dispatch names writes an answer, 20 a batch, more as the search widens, and the coordinator reads each: about 1,600 writes and as many reads a minute at 200/150, together 36% of all calls. The candidate budget (`candidateBudgetPerMinute`, 1,200 names a minute) is the setting for it.
4. **SQLite** (20% of the PDS's CPU at 100/75, profiled; 46% in PR 4): with the account databases kept open and their statements prepared (`actor_db_pool.ts`), what is left is running the queries and Kysely building each one anew.
5. **Signatures and key exchange** (19%, 12% in PR 4 of a larger total): every space read and write derives a key by P-256 key exchange (`@atproto/space`, `kem.js`), every token is signed with the account's secp256k1 key and checked. In JavaScript they were 42% (PR 4, profiled); native crypto (`native_crypto.ts`) does the exchange and the checks, and signing stays in JavaScript.
6. **Riders waiting for their task space.** A rider tries to open its task space until the coordinator has created it: first after 500 ms, then from 500 ms doubling to 4 s. At 200/150 that is 2.4 refused authorizations per request (10.1 in PR 4, when 85% of the refusals were riders that waited 16 s at the median); the rest are taxis that answered a task that ended without an assignment, whose dispatch is deleted without a name (ADR-018).

Memory is not a limit: at 200/150 the PDS used 1.2 GB, the coordinator 0.5 GB and the runner 0.8 GB; at 300/225 1.4, 0.6 and 1.0 GB.

## Prognosis for the demo server

On this machine one PDS with PR 5 carries 200 taxis and 150 riders at 0.7 of its core, with the call for offers out in a fifth of a second and the rider seeing the taxi after 14 s, and reaches its core at about 300 and 225 (above, while sharing two cores with the coordinator and the runner). Two PDSes at 200 and 150 use about half a core each. The demo server's core is about three times slower, so a PDS there needs about three times the CPU measured here, provided the native crypto is as much slower there as the JavaScript (`node -e` below measures it). A PDS with PR 5 used here 0.16 of a core at 40 taxis and 20 riders, 0.32 at 60 and 45, 0.43 at 100 and 75 and 0.70 at 200 and 150. Three times 0.32 is about a whole core, so on the server one PDS is at its core at about 60 taxis and 45 riders, where PR 4 was at 35 to 40 taxis and 25 riders:

| Setup | On this machine | On the demo server (core about 3× slower) |
| --- | --- | --- |
| One PDS, crypto in JavaScript (before PR 4's last commit) | 40 taxis, 20 riders | about 15 taxis, 10 riders |
| One PDS, PR 4 | 100, 75 | 35 to 40 taxis, 25 riders |
| One PDS, PR 5 | 200, 150; its core at 300, 225 | about 60 taxis, 45 riders |
| Two PDSes, PR 5 | 200, 150 at half a core each | about 100 taxis, 75 riders (each PDS with about half the load; the first carries the coordinator's intakes and is the busier) |
| Two PDSes, PR 5, on a server with cores as fast as this machine's | | 200, 150 with room to spare |

A faster core helps every part at once; more cores help only as more PDSes (ADR-019), because each PDS uses one. To compare servers, run the same two measurements on each, in the repository's folder:

    node -e 'const {p256}=require("@noble/curves/p256");const a=p256.utils.randomPrivateKey(),b=p256.getPublicKey(p256.utils.randomPrivateKey());let t=performance.now();for(let i=0;i<200;i++)p256.getSharedSecret(a,b);console.log((performance.now()-t)/200,"ms")'
    node -e 'const c=require("node:crypto");const a=c.createECDH("prime256v1");a.generateKeys();const b=c.createECDH("prime256v1").generateKeys();let t=performance.now();for(let i=0;i<2000;i++)a.computeSecret(b);console.log((performance.now()-t)/2,"µs")'

Here the first prints about 3 ms and the second about 100 µs; the demo server printed 9.1 ms for the first.

Routes are the other limit at that size: about 50 rides a minute ask the route service for up to three precise offers and the ride itself, close to 200 requests a minute, and putting 200 added taxis on the roads takes one request each, more where the first road found is too far. FOSSGIS's OSRM allows 60 a minute, so most offers would be straight-line estimates. Mapbox allows 300 a minute, but an account without a payment method stops at 10,000 Directions requests a month (Mapbox's sign-up guide), less than an hour at that rate, and beyond its free tier every request is billed. A self-hosted OSRM with a San Diego County extract needs well under 1 GB.

The deployment can run that OSRM itself (ADR-023; `deploy/_deploy.md`, Routes of our own). The taxis then price every offer along the roads at once, which takes the limit away, and with it each ride's second step: no taxi is asked twice. On a local PDS with 40 taxis and 20 riders (`LOAD_OWN_ROUTES=1`, where the stand-in route service counts as the taxis' own; one run each, 180 s) a ride took 18.1 offer writes where there were 20.9, 3.3 dispatch writes where there were 4.7 and 2.4 task state writes where there were 3.3, and the calls fell from 1,150 a minute with 27 rides to 1,014 with 25. The time from request to assignment stayed with the rounds (median 5.5 s, was 5.0 s; nine in ten within 8.3 s, was 10.1 s).

What the free taxis' rounds cost (`LOAD_CRUISE=1`; without it the driver's taxis stand, as the headless demo's do): 200 taxis with 2 riders, 180 s on a local PDS, wrote 661 statuses where standing taxis wrote 211 (200 of them at the start), and the coordinator read the offer intake 521 times where it was 71. That is about 300 calls a minute more, 0.07 of the PDS's core where it was 0.02. The runner's event loop was busy 2 % of the time, and one page got 2.4 MB of events a minute. With a route service of the deployment's own the taxis therefore keep cruising while several people share the demo (`parksWhenShared`), at half the speed and half the status writes of these numbers (5x).

## What would help next

1. A faster core for the PDS: a dedicated vCPU of a current generation, compared with the two measurements above. Every part of the PDS gains from it.
2. Two PDSes on the server (ADR-019, `deploy/_deploy.md`), once the demo grows past one PDS.
3. Fewer answers: a candidate budget matched to the PDS (`candidateBudgetPerMinute`), or smaller first batches (`candidatesPerTask`); offers are now the most frequent write and read.
4. Upstream (`@atproto/pds` 0.6.4, `@atproto/space` 0.1.0): account databases kept open with their statements prepared, and native crypto, so `actor_db_pool.ts` and `native_crypto.ts` can go.
5. Riders learning that their task space is open without asking again, for example from a notification; and closing the dispatches of a task that ends without an assignment with an outcome, so its candidates need not look (ADR-018).
