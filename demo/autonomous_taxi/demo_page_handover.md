# Demo page v2: handover

Status on 2026-12-05. What the branch `feature/demo-page-v2` adds to the taxi demo, which files it touches, what was checked, what is still weak, and where it could go next. The reference for how things work stays in the overview docs (`_autonomous_taxi.md`, `view/_view.md`); this file is the story around them.

## 1. State of the work

- Branch `feature/demo-page-v2`, based on `c451c73`, the tip of `feature/demo-road-navigation` (PR #65). Once that PR is merged, rebase onto `develop`.
- Nothing in `core/`, `hivemind_sdk/` or `services/` was changed. The demo reads three things from `core/`: `DEFAULT_BILLING_CONFIG`, `extraAssignmentFeeMinor` and `BillingRuntime.applyPaymentEvent`.

## 2. What the demo is now

Before: one ride, started by the demo process itself, shown on a map with a list of steps.

Now: a page that shows the protocol at work and lets a presenter drive it. As the brief says, it is not the user-facing view: it is there to show how the protocol works and which steps make the automated routing and assignment happen.

- A map, four tabs (Ride, Feeds, Operators & billing, Messages) and a protocol inspector at the bottom with every step, its record and its protocol log entry.
- One simulated rider, moved and operated from the page: set pickup and destination, see the expected time, request a ride in either selection mode, choose an option, cancel. Next to it, what only the coordinator sees of the same request.
- Two feed owners with four zones (three public ones that overlap, one private), three operators, eleven taxis.
- Controls for the presenter: time scale, a feed's answer window, the private feed's allowlist, a simulated failed payment.

Requirements from the demo brief, and where they stand:

| Requirement | State |
| --- | --- |
| Full interactive UI first | Done. The second half, "reduce to the most necessary elements", is not done |
| Layout of the first prototype | Kept: header, map, sidebar with tabs, inspector at the bottom |
| All protocol steps, timestamped, "current request only", resizable at the bottom | Done (`view/components/protocol_steps.tsx`) |
| Overlapping spaces | Three public zones overlap; a request from downtown goes to all three |
| Three tabs: ride, spaces, organizations with their taxis | Done, plus a fourth |
| Message types and message content, privacy explained | Messages tab (`messages_tab.tsx`, `library/message_types.ts`) |
| Automatic assignment or the best 3 options | Done. A sliding switch, not a checkbox: "Auto recommend" / "Choose myself" |
| Refuse a stop more than 500 m from a road | Done by the simulated rider (`rider_app.ts`, `DemoConfig.maxOffRoadMeters`), not in `core/` |
| Match steps with log snippets | "Show log entries" in the inspector |
| Selection by time to pickup, not distance | Nothing to change: the ride task type already ranks by pickup time 50 %, price 40 %, trip time 10 % (`core/protocol/type_definition/task_types/taxi_ride.ts`) |

## 3. Features added

The page comes first: it is what a viewer sees. Then what the demo simulates behind it. Each feature is described where it lives: the page's in `view/_view.md`, the rest in `_autonomous_taxi.md`.

Two words used below:

- **The demo process** is what `npm run demo` starts (`run_demo.ts`): the real coordinator and SDK clients, with simulated participants around them. The overview docs call it the demo runner.
- **The simulated rider** is the one requester in the demo: an account that uses the SDK's requester client as a rider's application would (`rider_app.ts`, and "Rider app" on the page). It exists so the protocol has a requester to show. It is not an application for riders, and neither is the page.

**The page**

- Header with time scale, route service, protocol anomalies (counted from the coordinator's protocol observer) and the connection.
- Map: zones as boundary lines (dashed public, dotted private, magenta where the request was sent); a line from the pickup to every taxi that got the call, by its answer; taxis with a dashed halo while an offer is out and a solid ring on the ride; the course; draggable pins for pickup and destination; a legend, one line below the other as on the first demo; day and night mode with its own base map.
- Ride tab: request form, a sliding switch for the selection mode, the ride with its steps, options and figures; below it the coordinator's side (zones, answers, phase), tagged "Last request" once the ride is over.
- Feeds tab: feeds by owner, answer window slider, allowlist of the private feed.
- Operators & billing tab: status, invoice, taxis folded away; a click on a taxi, here or on the map, flies the map to it and shows its details and agent profile.
- Messages tab: the record types of a ride in order, who writes each, where it is kept, who can read it, the latest record as JSON, and who learns what.
- Protocol inspector: filters by who acted (Ctrl or Cmd with a click shows one alone), "Current request only", "Show log entries", details on the right, height by dragging.
- A click on the pickup or the destination in the Ride tab flies the map there. A click on the map itself moves nothing.

**Behind the page**

- Events of one frame applied in one update; the inspector left out of updates that do not concern it.
- Shapes that did not move keep their coordinates array; no map update during a zoom; shapes drawn anew on every frame of a flight.
- Tunable values in `DemoConfig` and `ViewConfig`; the limits of commands come from the demo process in the snapshot.

**The simulated rider**

What the requester does before and around the protocol's own steps, so that the times and places on the page make sense to a viewer.

- Road check: a stop more than 500 m from a road is refused, with a message that names the stop; so are two stops that no road joins.
- Roadside points: a place inside a block gets the point where the road is reached; the ride starts and ends there and the course no longer crosses the block.
- Addresses next to the coordinates of pickup and destination.
- Expected time before a request: the nearest free taxi's way to the pickup plus the drive, both along the roads, from the one route request the road check makes anyway.
- Per option in choose mode: the time until the destination (pickup plus trip, from the offer), the pickup time and the fare.
- During a ride: countdowns to the pickup and to the destination, from the arrival times in the taxi's own reports.
- One route request per pair of places: the request reuses the check made when the places were set.

**The simulated taxis**

- Time scale changed at run time; 10 simulated seconds each for boarding and alighting.
- Free taxis cruise along the roads, with a budget of route requests per run.
- A taxi whose ride is cancelled stops and is free again (`endRide`).
- Ticks counted by the clock, so a ride takes the time its route says.

**Operators and billing**

- The billing plan and each operator's invoice for the run.
- A simulated failed payment: the operator is suspended, its taxis get no calls; a payment makes it active again.

**Between the page and the demo process**

Before, the demo process ran one fixed ride and the page only watched. Now the page tells it what to do.

- An event stream with a snapshot for pages that connect late, and a command endpoint (`setPickup`, `setDropoff`, `requestRide`, `selectOption`, `cancelRide`, `setAnswerWindow`, `setRiderAllowed`, `setTimeScale`, `setOperatorSuspended`).
- The larger scenario: two feed owners, four zones, three operators, eleven taxis numbered per operator.
- Both selection modes from the page; headless, the scenario's ride as before.
- The protocol log on the page: every step with its category, its record and its log entry.

## 4. Running and checking

Running is described in `_autonomous_taxi.md` (Running it): `npm run demo`, then `cd view && npm run dev`.

What was run on this branch, on a Windows machine:

| Check | Result | How |
| --- | --- | --- |
| TypeScript, repository | passes | `tsc` over `core`, `services`, `hivemind_sdk`, `demo`, `scripts`, `tests` |
| Taxi demo tests | 82 of 82 pass | `node --test` on `tests/applications/autonomous_taxi/*.test.js` |
| Biome | passes | on the 40 changed files, as LF copies (the working tree has CRLF on Windows) |
| Page | `npm run typecheck` and `npm run build` pass | in `view/` |
| Page by hand | the features of section 3 were tried in a browser at least once, most of them by night only | http://localhost:3000, in-memory network, Mapbox routes |

Not run, and why:

- **`npm test` as a whole.** Only the taxi demo's tests were run.
- **`tests/e2e/one_ride.test.ts`.** It compiles. It cannot run on Windows: the PDS creates a folder named after a DID, and Windows allows no colon in a folder name. Run it on Linux or macOS, or in CI.
- **`npm run check` on the whole repository.** Run it before the pull request.
- **A PDS.** Everything was run on the in-memory network. On a PDS the demo now needs more accounts (one per feed owner, operator and vehicle; `_autonomous_taxi.md`, On a PDS); this was not tried.

## 5. What changed

### Demo process (`demo/autonomous_taxi/`)

| File | New or changed | What it holds now |
| --- | --- | --- |
| `run_demo.ts` | changed, mostly rewritten | Wires the parts: billing plan and invoices, address lookup, the look ahead for the page (roadside points, drive time, nearest free taxi), cruising, the headless run with its exit codes |
| `event_stream.ts` | new | Server-sent events with a snapshot for late pages, and the command endpoint |
| `demo_commands.ts` | new | Checks each command against `DemoConfig.commandLimits` and carries it out as the participant who would |
| `rider_app.ts` | new | The simulated rider: road check, roadside points, drive time, request, select, cancel, and the ride as the SDK's task handle shows it |
| `coordinator_view.ts` | new | The coordinator's side, read from its protocol log: zones a task went to, answers, what each taxi does; tells when a ride ended under its taxi |
| `place_names.ts` | new | Address near a point (Mapbox Geocoding with a token, else Nominatim) |
| `demo_events.ts` | changed | Every type the demo process and the page share: events, commands, limits |
| `demo_network.ts` | changed | Several feed owners and operators; answer window, allowlist and suspension at run time |
| `demo_connection.ts` | changed | In memory, a payment can be made to fail |
| `protocol_steps.ts` | changed | Each step carries its category, record and log entry |
| `simulation/taxi_behavior.ts` | changed | Time scale at run time, boarding and alighting, cruising while free, `endRide`, ticks counted by the clock |
| `simulation/road_routes.ts` | changed | `roadsideStops`, `joinRoads` |
| `config/demo_config.ts` | changed | Command path and size, `commandLimits`, `placeNames`, `roadsideMinMeters` |
| `config/scenario.json`, `config/taxi_fleet.json` | changed | The scenario above; vehicles numbered per operator; `boardingSeconds`, `alightingSeconds`, `cruise` |

### Tests (`tests/`)

| File | New or changed | What it covers |
| --- | --- | --- |
| `applications/autonomous_taxi/rider_app.test.ts` | new, 10 tests | Road check and roadside points with a fake route service; one route request per pair of places; rides on the in-memory network: request, select, cancel |
| `…/coordinator_view.test.ts` | new, 8 | Zones, answers and taxi status from log entries fed by hand |
| `…/demo_commands.test.ts` | new, 9 | Every command: refused when wrong or outside the limits, carried out otherwise |
| `…/event_stream.test.ts` | new, 6 | Over HTTP on the same machine: snapshot, late pages, answers to commands |
| `…/place_names.test.ts` | new, 6 | Which service is asked, pacing, failures without the token in the message |
| `…/taxi_behavior.test.ts` | changed, +3 | A ride that is ended stops, also before the taxi set off; a late timer does not lengthen a ride |
| `…/road_routes.test.ts` | changed, +1 | Where each stop meets the road |
| `…/scenario_ride.ts`, `demo_network.test.ts`, `e2e/one_ride.test.ts` | changed | Follow the new scenario |

For the tests, two small additions to production code: `EventStream.port`, and an injectable `fetchPlace` in `placeNamerOf` (as `OsrmRoadRouterOptions.fetchRoute` already does).

### Page (`view/`)

| File | New or changed | What it holds now |
| --- | --- | --- |
| `components/demo_view.tsx` | changed | Page frame, header, tabs, day and night mode; applies the events of one frame in one update |
| `components/demo_map.tsx` | changed | Map: zones, taxis, lines to the taxis that got a call, the course, pins, legend, flights, no updates during a zoom |
| `components/ride_panel.tsx` | changed | Ride tab: request form with the expected time, the ride with its countdowns, the options, and the coordinator's side |
| `components/protocol_steps.tsx` | changed | Protocol inspector |
| `components/spaces_tab.tsx`, `operators_tab.tsx`, `messages_tab.tsx` | new | The other three tabs |
| `library/demo_state.ts` | changed | One reducer from events to the page's state |
| `library/demo_commands.ts`, `message_types.ts`, `geo_points.ts` | new | Posting commands; texts of the Messages tab; points in degrees and distances |
| `app/globals.css`, `app/layout.tsx` | changed | All styles with day and night colours; the IBM Plex fonts |
| `view_config.ts`, `next.config.ts` | changed | Page settings; `/runner/*` is passed on to the demo process, so other machines need only the page's address |

### Docs

`_autonomous_taxi.md`, `view/_view.md`, `demo/_demo.md`, `tests/_tests.md` and README steps 7 to 9 follow the code. This file is new.

## 6. Where the route service is asked

One ride asks the route service 1 + N + 1 times, N being the taxis that answer the call with more than a first look. Each request returns the way and the time of every stretch together.

| Step | Who asks | Stops | Used for | Requests |
| --- | --- | --- | --- | --- |
| A place is set or moved | Simulated rider; the demo process adds the nearest free taxi's place | taxi, exact pickup, exact dropoff | Road check, roadside points, the expected time before a request | 1 |
| Request | Simulated rider | none: the check above is kept for the same places | Refusal | 0 |
| Dispatch | nobody | pickup and dropoff rounded to a 0.005 degree grid (up to 400 m off) | | 0 |
| Offer | Each taxi within its pickup distance by a first look (straight line) | taxi, rounded pickup, rounded dropoff | Pickup time, trip time, distance and price of its offer | 1 each |
| Assignment | The assigned taxi | taxi, exact pickup, exact dropoff | The drive, and the arrival times in its reports | 1 |
| Ride over | Demo process | as the first row | The expected time for the next request | 1 |

Free taxis also ask once per cruising round (`TaxiFleetConfig.cruise`, at most `maxRounds` per run). Headless, nothing cruises.

Why the numbers on the page differ by a minute or two:

- The time before a request is for exact places and the taxi nearest as the crow flies. An offer is for rounded places, and each taxi's own way.
- Each number is rounded to whole minutes on its own.
- Routes come with live traffic (Mapbox `driving-traffic`); two requests seconds apart can differ.
- A rider who takes time to choose is not counted. At time scale 10, six real seconds are one simulated minute.

## 7. Stand-ins and shortcuts worth knowing

All are listed in `_autonomous_taxi.md` (Stand-ins). The ones a new owner should have in mind:

- **A taxi is told that its ride is over.** The agent client tells a behavior nothing of a task's end, so a taxi whose ride was cancelled would drive on, answer "busy" and leave the next request without offers. `run_demo.ts` calls `TaxiBehavior.endRide` when the coordinator's log shows the end. A real agent needs this from the SDK.
- **The nearest free taxi is picked by the demo process**, which sees every taxi. A real requester would not. It is there so the viewer sees an honest total time before requesting.
- **A failed payment** is reported by a stand-in for the payment service, in memory only.
- **The page draws shapes anew during a flight** with two of Leaflet's internal methods (`Renderer._onZoomEnd`, `Renderer._update`, Leaflet 1.9; `demo_map.tsx`, `ShapesInFlight`). No public call does this. Check it when Leaflet is updated.

## 8. Experiments and what was decided

Four questions were settled by measuring. The first three were measured outside the repository, on a copy of `view/`, in a headless Chrome driven through the DevTools protocol, in development mode, one run each: read them as directions, not as figures. Nothing of the experiments is in the repository.

### A. Can the page render faster?

15 s per run. "Load": 200 extra taxis that move ten times a second. "Pan": the map dragged and zoomed by script.

| Variant | Scenario | Frames per second | Longest frame | Main thread busy |
| --- | --- | --- | --- | --- |
| As it was | load | 172.5 | 50 ms | 60.2 % |
| Events per frame, inspector memoised | load | 202.1 | 29 ms | 50.6 % |
| Canvas for the shapes | load | 176.1 | 63 ms | 59.1 % |
| No CSS filter on the tiles | load | 167.5 | 50 ms | 59.8 % |
| More tiles kept, none loaded while zooming | load | 172.3 | 54 ms | 57.7 % |
| As it was | pan | 197.5 | 54 ms | 46.3 % |
| Events per frame, inspector memoised | pan | 231.8 | 21 ms | 35.0 % |

- **Taken:** events per frame and the memoised inspector. Known cost: a tab in the background draws no frames, so its events wait and are applied at once when it returns.
- **Not taken:** canvas (no gain at about 200 shapes, cancels the gain above under load, and two CSS animations would go). The tile filter and the tile settings made no difference that a headless browser can measure; they were left as they were.
- The page was already above 170 frames per second; the gain matters with many riders at once.

### B. Why do the shapes lag behind the map while it zooms?

Measured: where a zone's circle is on screen in every frame of a zoom, against where the tiles put the same place.

| Variant | Zoom in one step: largest offset | Time out of step |
| --- | --- | --- |
| As it was | 75 px | 229 ms, the whole animation |
| Unmoved shapes keep their coordinates array | 0.7 px | none |
| No map update during a zoom | 0.6 px | none |

- **Cause:** on every update the page handed every shape to Leaflet again with a new coordinates array. Leaflet sets the target zoom when a zoom animation starts and enlarges the SVG layer with CSS; a shape handed to it during the animation was drawn for the target zoom and enlarged as well. Measured: exactly twice (zooming in) or half (zooming out) the tiles' scale.
- **Taken:** both. The first alone leaves a moving taxi, its course and the lines to it out of step; the second covers them, and costs a taxi standing still for the 0.25 s of a zoom.
- **Flights** (to a taxi, a feed, a place) last up to two seconds, during which Leaflet enlarges the one drawing: taxis grew to many times their size. Now the shapes are drawn anew on every frame of a flight. Measured over a flight of four zoom levels: the largest taxi stayed at 16 px. This uses two of Leaflet's internal methods (section 7).
- **Not taken:** a larger SVG layer (shapes at the edge appear only when a zoom out has ended). It would be nine times the area; its cost was not measured.

### C. Can the bare ground after a zoom out be avoided?

Tried: the same base map at one low zoom level underneath. Measured with the cache off: the share of the map without a tile after zooming out two steps.

| Variant | Largest share bare | For how long |
| --- | --- | --- |
| As it was | 36 % | about 0.2 s |
| Layer of zoom 10 or 8 underneath | 31 to 36 % | about 0.2 s |
| Layer of zoom 6 underneath | 13 % | about 0.2 s |

- **Not taken.** Bare ground lasts as long as the animation and no longer; a layer of zoom 6 is a blur of two colours at street level. By night the ground under the tiles is dark now, which was the visible part of the problem.
- Before a demo, go through the area once at each zoom level: the browser then has the tiles.

### D. Are the times on the page right?

Checked against the demo process's own records of real rides on the in-memory network with Mapbox routes.

| What was wrong | Found | Done | After |
| --- | --- | --- | --- |
| A ride took longer than its route said | A tick was counted as `tickMs`, but timers fire late: about 14 % slow over a ride | Ticks counted by the clock | Offer 17 min, ride 17.6 min |
| The time before a request was far too low | The pickup was guessed in straight lines: 2 min where the roads took 7 to 11 | The nearest free taxi's place goes into the road check's route request | Before the request 21 min; the three offers 19, 19, 20 min |
| No offers after a cancelled ride | The assigned taxi drove on and answered "busy"; the others were out of range | `endRide` | The same taxi took the next request |
| Offer against ride | Nothing wrong: a taxi's reports matched its offer to within seconds (702 s offered, 711 s reported) | | |

One ride each; other places and other taxis will differ, most of all the time before a request (section 9).

### Other decisions

| Question                                             | Decision                                                                                                                                         |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Day and night                                        | Both; night uses Esri's Dark Gray Canvas, which needs no key                                                                                     |
| Tunable values                                       | In `DemoConfig` and `ViewConfig`; what a command may ask for is the demo process's and reaches the page in the snapshot (style sheet, section 6) |
| Simulated or real seconds for boarding and alighting | Simulated, 10 s each                                                                                                                             |
| A click on the map sets the destination              | Removed: both pins are dragged                                                                                                                   |


## 9. Known weaknesses

Demo process and protocol:

- A ride on a PDS with the larger scenario was not tried.
- `endRide` is a stand-in (section 7).
- The expected time before a request is as of when the places were set. Taxis cruise afterwards, so it ages until a place moves or a ride ends.
- The nearest taxi as the crow flies is not always the fastest by road; the expected time can be a minute or two above the best offer.
- An offer is estimated for rounded places. The taxi does not add a margin for that.
- A taxi that gets no route before its offer is due estimates with straight lines (`roadDistanceFactor`), which reads low in San Diego. With a short answer window and many taxis this happens more often, since requests to Mapbox are spaced 210 ms apart.
- Eleven taxis, each with one ride at a time (ADR-008): several riders at once would mostly get no offers.

Page:

- While the tab is in the background the browser draws no frames, so events queue and are applied at once when the tab returns. No mitigation yet.
- During a zoom or a flight the taxis stand still, then jump to where they are.
- Arrival times use the browser's clock against the demo process's. On another machine with a different clock they shift; at time scale 10 a second of difference is ten simulated seconds.
- The options of a ride show what each taxi offered; they are not counted down while the rider chooses.
- The fonts are downloaded at build time (`next/font/google`). Whether CI can reach Google Fonts was not checked.
- The UI was not reduced yet, and was looked at mostly in night mode in the last rounds.
- `globals.css` is one file of about 1,800 lines.

Process:

- Mapbox: check the usage statistics and rotate the token before a demo for the class.

## 10. Where it could go

**Demo iteration 2: the whole class on one map.** The protocol side already serves many requesters. The demo assumes one rider in three places, and these are the work:

| Needed | Today | Change |
| --- | --- | --- |
| One rider per person | One requester account, made at start; `RiderApp` holds one ride | Make accounts at login; one `RiderApp` per person |
| Each page sees its own ride and places | Every event goes to every page; one `ride`, one `riderPlaces` | Keep them per rider; send a rider's events to that rider only. Decide what the inspector and the Messages tab show, since records hold other riders' places |
| Login with a name and a shared password | No identity; any page may send any command | A login call that returns a session token; every command carries it |
| Presenter's controls | Open to every page | Bind time scale, answer windows, allowlist and payments to a presenter role |
| Spawn points, own marker larger, colours, rate limits | | Small, once the above is in |

Risks to settle first: the number of taxis; Mapbox's limit of 300 route requests a minute, since every request costs one for the rider and one per answering taxi; and the page running as a production build for a hundred connections, which was not tried.

**Fewer route requests: one per operator, not one per taxi.** Today each taxi asks for its own way to the pickup. In practice an operator's dispatch system does that for its fleet. The taxis of one operator could share one many-to-one request (Mapbox's Matrix API) that returns every taxi's time and distance to the pickup, plus one request for the trip itself. Per ride that is one request per operator (three) in place of one per answering taxi (up to eleven). To check first: the Matrix API is billed per pair of origin and destination and has its own, lower, rate limit; and it returns no geometry, which an offer does not need. The work stays in `simulation/taxi_behavior.ts` and `simulation/road_routes.ts`.

**Smaller steps:**

- Keep each leg of a route for some seconds, by its two ends. Every offer then carries the same trip time, and a rider who cancels and requests again from the same place costs no new requests for taxis that have not moved.
- Count the options down from the offer's `createdAt`, as the lexicon defines `pickupEtaSeconds`.
- Let a taxi add a margin for the rounded places to its offer.
- Write the options as "19 min: 7 to the pickup, 12 for the trip", rounded once.
- Apply queued events in steps when a background tab returns.
- Reduce the UI to what a first-time viewer needs, as the brief asks.
- Ask the SDK's owners for a way to tell a behavior that its task ended; then remove `endRide`'s stand-in.
- Split `globals.css` by area.
