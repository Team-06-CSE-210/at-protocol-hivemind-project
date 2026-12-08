# Autonomous taxi demo

The taxi network end to end (D1, #41), shown on the demo page in `view/` (D2, #21). `npm run demo` sets up feed owners with overlapping zones, three taxi operators with their taxis, and a rider; the page then requests rides, one at a time, and shows every step on the protocol. The coordinator (with the services `main()` uses), the SDK clients and `TaxiBehavior` are the real ones. They talk through `AtprotoGateway`, so the same steps run on the in-memory network and on a PDS: the local one of `npm run pds:local`, or a deployed one (`deploy/_deploy.md`). The coordinator's protocol observer logs everything written on the protocol.

| File | What it is |
| --- | --- |
| `run_demo.ts` | Entry point (`npm run demo`): sets up the network and the event stream, shows the protocol log, runs the rides the page asks for (or, headless, the scenario's ride) |
| `demo_connection.ts` | Where the participants act (`--network`): in memory, with `startInMemoryCoordinator` and its protocol observer in this process; or on a PDS, where the demo accounts log in (or are created) and an observer reads as the coordinator if its password is at hand |
| `demo_network.ts` | The participants and their onboarding in the order of README step 7 (items 2 to 4), the same on either network: the feed owners and their zones (declared with `declareFeed`), the operators and their taxis (each a `HivemindAgent` that verifies its assignments against the coordinator's attestation key; on a private zone the owner allows it with `setFeedMember`), the rider |
| `rider_app.ts` | `RiderApp`: the rider's app, one ride at a time; checks that the stops lie near a road (one check per pair of places, also for the roadside points the page shows), requests the ride and follows it through the task handle, selects and cancels |
| `demo_commands.ts` | The commands the page posts: checked, then carried out as the participant who would do it |
| `event_stream.ts` | `EventStream`: the current state, the server-sent events, and the command endpoint |
| `coordinator_view.ts` | `CoordinatorView`: what only the coordinator sees, read from its protocol log: the zones each task went to, every answer, what each taxi is doing |
| `place_names.ts` | `PlaceNamer`: the address near the rider's pickup and dropoff, for the page only (Mapbox's Geocoding API with `MAPBOX_ACCESS_TOKEN`, else OpenStreetMap's Nominatim, at most one request per second); the protocol carries the coordinates, never the address |
| `protocol_steps.ts` | The coordinator's protocol log in words, for the page and the terminal, with the record and the log entry each step comes from |
| `demo_events.ts` | The event and command format between the runner and the page (type-only) |
| `zone_colors.ts` | The taxis' colours on the map: a taxi takes the colour of the zone it belongs to, in its operator's shade there (Map colours) |
| `config/scenario.json` | The feed owners and their zones (feed declarations, each with its colour on the map), the operators with their zones and vehicles, and the rider's first pickup, dropoff, passengers and selection mode (the headless ride) |
| `config/spawn_zones.json` | Where the demo at scale puts its added taxis and the crowd's riders: per zone (a feed's `rkey`), its `parts` of the taxis and of the riders; a zone's share is its parts over all parts of the list. Now: taxis 5/8 San Diego County, 2/8 central San Diego, 1/8 downtown; riders 2/5 central San Diego, 2/5 the county, 1/5 downtown |
| `config/taxi_fleet.json` | The vehicles, the simulation speed (`timeScale`), how long before an offer is due it stops waiting for a route (`offerReserveMs`), how long a taxi stands while riders get in and out (`boardingSeconds`, `alightingSeconds`: 10 simulated seconds each, so one real second at `timeScale` 10), how free taxis drive around (`cruise`), and how often a taxi looks whether its status changed enough to report it for the coordinator's pre-filter (`statusIntervalMs`, 30 s at `timeScale`, the same simulated time at any other speed: `simulation/time_scale.ts`; ADR-017) |
| `config/demo_config.ts` | `DemoConfig`: port and paths of the event stream and the commands, what a command may ask for (`commandLimits`, which the page receives in its snapshot) and how long it may be, snapshot size, the address lookup (`placeNames`), waits and poll intervals in memory and on a PDS, the port of the notification endpoint for push on a PDS (`spaceNotifyPort`, ADR-016), protocol log file, the route services (`roadRouting`), how far from a road a stop may lie (`maxOffRoadMeters`), from how far off the road a stop is moved to the roadside (`roadsideMinMeters`), the shades of a zone's colour for the operators that serve it (`operatorShades`) |
| `simulation/taxi_behavior.ts` | `TaxiBehavior`: how a simulated taxi answers dispatches (a quick estimate, then a precise offer when asked) and drives a ride; `setTimeScale` changes its speed while it runs |
| `simulation/home_area.ts` | `HomeArea`: the zones a taxi serves, with an edge score per point (0 at a zone's centre, 1 on its border); where a free taxi turns on its round, and where it drives back to from outside |
| `simulation/scaled_fleet.ts` | The demo at another size: the fleet grown into the zones of `spawn_zones.json` (or cut), the added taxis put on roads (`startsOnRoads`), the crowd's random rides (`rideIn`) |
| `simulation/road_cells.ts` | `RoadCells`: places on roads the demo knows (the taxis' starts, their routes), one per 100 m cell, so the crowd can tell whether a point lies near a road without asking the route service |
| `simulation/road_routes.ts` | `RoadRouter`: the legs of a ride along the roads, with the time of every stretch; `OsrmRoadRouter` asks a service that answers in OSRM's format (an OSRM server of one's own, Mapbox, FOSSGIS's OSRM) for the whole way (`route`) or for the legs' meters and seconds alone (`estimate`, all an offer needs), `routeServiceOf` picks the one to use, `straightRoute` is the fallback |
| `demo_page_handover.md` | Handover notes for the demo page v2 (2026-12-05): what was built and checked, known weaknesses, where the route service is asked, and where the demo could go next |

## The scenario

| Who | What |
| --- | --- |
| San Diego Mobility Council (`zone-owner`) | Three public zones that overlap, each a polygon that takes only rides that start and end in it: Downtown San Diego (red on the map, 6 s answer window; from the airport and the bay east to Lemon Grove), Central San Diego (blue, 10 s; from La Jolla, Point Loma and Coronado, out to sea along the coast, to Santee and the border), San Diego County (green, 8 s) |
| UCSD Campus Services (`campus-owner`) | UCSD Campus, a private zone (violet, 5 s): only the agents and requesters it allows, and only rides that start and end on campus (`coversWholeTask`, ADR-014) |
| Hivemind Robotaxi Co. (`operator`) | Hivemind Taxi 1 to 3 on Downtown, Hivemind Taxi 4 on Central San Diego |
| Pacific Robotaxi (`op-pacific`) | Pacific Van 1 and 2, Pacific Taxi 3 to 5 on San Diego County, spread from La Jolla to Chula Vista |
| Harbor Cabs (`op-harbor`) | Harbor Cab 1 and 2 on Central San Diego, the second operator there |
| Mesa Mobility (`op-mesa`) | Mesa Shuttle 1 to 3 on San Diego County, the second operator there, from Escondido to Chula Vista |
| Triton Shuttle (`op-triton`) | Triton Shuttle 1 and 2 on UCSD Campus, allowed there by its owner |
| Rider | Registers as requester; not on the UCSD allowlist at first |

Vehicles are numbered per operator, in their ids (`hivemind-1`), names and plates alike.

### Map colours

Each zone has a colour in `config/scenario.json` (`color`, next to its declaration; it is not part of the record), and the page draws its boundary in it. A taxi takes the colour of the zone it belongs to: its own zone if it has one (the taxis `--taxis` adds, `homeZone`), else the first of its operator's zones that covers its start, else its operator's first zone. It keeps that colour while it drives, and it serves that zone alone: its agent profile lists only that zone's feed and task types, it follows only that feed (a private one only with its owner's leave), it cruises there while free, and it charges that zone's fares (Fares). The operators that serve a zone, in the scenario's order, each get a shade of the zone's colour (`DemoConfig.operatorShades`): the first the zone's own, the next ones a hue a little to either side, lighter or darker. Central San Diego has two operators (Hivemind, then Harbor Cabs), and so has the county (Pacific, then Mesa Mobility); downtown and the campus have one each. The zones' colours are muted, darker and less saturated than the map's signal colours. The runner works the colours out (`zone_colors.ts`) and sends them with the zones and taxis; the page draws what it gets.

### Fares

Each public zone has its fares (`config/taxi_fleet.json`, `pricingByZone`), and a taxi charges those of the zone it serves, the configured vehicles as much as the copies `--taxis` adds; the campus shuttles stay free. The tiers cross over, so that the zone's own taxis are the cheapest for the rides it is meant for: downtown for short ones, central San Diego for middling ones, the county for long ones.

| Zone | Base fare | Per km | Per minute |
| --- | --- | --- | --- |
| Downtown San Diego (red) | $2.00 | $1.60 | $0.30 |
| Central San Diego (blue) | $4.00 | $1.20 | $0.30 |
| San Diego County (green) | $8.20 | $0.85 | $0.30 |

At about 40 km/h (1.5 minutes a km) a ride costs $2.00 + $2.05/km downtown, $4.00 + $1.65/km in central San Diego and $8.20 + $1.30/km in the county: downtown is the cheapest up to 5 km, central San Diego from 5 to 12 km, the county beyond 12 km. The price weighs 40 % of a ride's rank (`taxi_ride.ts`, `defaultCriteria`), next to the pickup time (50 %) and the trip's length (10 %), each in proportion to the best offer (ADR-021): a fare a tenth higher loses a tenth of the price's weight, and a taxi 10 minutes further away wins only if its fare is 30 to 40 % lower. So a taxi much nearer can still win a ride that another zone's fares would suit better.

A zone takes only rides that start and end in it (`coversWholeTask`), and a taxi serves its own zone alone. A ride that starts downtown and ends outside it is therefore never offered to the downtown taxis, however near they stand: it goes to central San Diego's and the county's. With the crowd's rides, which end 1 to 15 km from where they start, that is about two of three rides out of downtown.

A request goes to every zone that serves rides and covers the pickup, so the first ride (downtown) is dispatched into three feed spaces at once. The coordinator collects offers until the longest answer window of those zones has passed, or every eligible taxi has answered.

## Running it

1. `npm run demo` builds and starts the network, then waits for the page.
2. In a second terminal, start the page: `cd view && npm ci && npm run dev`, and open http://localhost:3000 (`view/_view.md`).
3. Sign in on the page with the user `hivemind` (`DEMO_USER`), the password (`DEMO_PASSWORD`; without one set, any password will do) and a name, then request a ride. With `timeScale` 10 one takes about two minutes; the page's time scale makes it faster.

| Option (`npm run demo -- …`) | What it does |
| --- | --- |
| `--network memory` | The default: everything in this process, on the in-memory network |
| `--network local` | The local PDS (`npm run pds:local`) and the coordinator started with `npm run coordinator -- --local` (README, steps 5 to 7) |
| `--network <file>` | A deployed PDS and coordinator, from the deployment's config file (`deploy/hivemind.json`, `deploy/_deploy.md`); its `demo.pdsUrl`, if set, is the PDS the demo's accounts live on (ADR-019) |
| `--demo-pds` | With `--network local`: the demo's accounts on the second local PDS (`npm run pds:local -- --demo-pds`, handles under `.test2`), and the coordinator following its firehose too (its config's `runtime.moreFirehoseUrls`: `["ws://localhost:2584"]`) |
| `--headless` | Runs the scenario's ride at once, without the page, and ends with it: exit code 0 if the ride completed and the protocol log shows no anomaly, 2 if it completed but the protocol log was off or did not show the ride's end in time, 1 otherwise |
| `--log <file>` | Appends the protocol log to the file as JSON lines, records included (default: `DemoConfig.protocolLogFile`, none) |
| `--taxis <n>` | Runs n taxis: the fleet's own vehicles, then copies of them in the zones of `config/spawn_zones.json` by their shares, a zone's copies from its operators in turn (`simulation/scaled_fleet.ts`; `hivemind-5`, "Hivemind Taxi 5", plate `HM-005`, …). Not with `--headless` |
| `--crowd <n>` | Adds n riders besides the page's, each its own account (`demo-crowd-1`, …), who ask for rides one after another in the zones of `config/spawn_zones.json` by their shares (`crowd.ts`, see At scale). Not with `--headless` |

Without the flags, the environment sets the same (`deploy/demo.env` on the server): `HIVEMIND_DEMO_SIZE` by name, `default` (30 taxis, 5 riders in the crowd), `medium` (100, 20) or `large` (200, 40) (`DemoConfig.sizes`); else `HIVEMIND_DEMO_TAXIS` and `HIVEMIND_DEMO_CROWD` as numbers, which a size overrides. Empty or unset, the fleet's own taxis and no crowd.

The terminal shows every protocol step either way.

On a PDS:

- The demo accounts (`demo-zone-owner`, `demo-campus-owner`, `demo-operator`, `demo-op-pacific`, `demo-op-triton`, one per vehicle such as `demo-hivemind-1`, `demo-rider`, and with `--crowd` `demo-crowd-1` and on, each under the PDS's handle domain) log in with `HIVEMIND_DEMO_PASSWORD`; the first run creates them. A PDS that requires invites needs `HIVEMIND_DEMO_INVITE_CODE`, with one use per account still to be created (seventeen on a fresh PDS at the default size; with `--taxis 200 --crowd 150`, about 360), or `PDS_ADMIN_PASSWORD`, with which the runner makes codes of 20 uses, a new one when the last is spent.
- The protocol log needs the coordinator's password (`HIVEMIND_ACCOUNT_PASSWORD`): the observer reads every space with the coordinator's account. Without it the demo shows only its own calls and the rides.
- Rides from earlier runs are still in the spaces, and the observer reads them too. They go to the log file; the page and the anomaly count show only this run's rides (a task whose first record was written before the run started, or that the observer reports before the run's first request, is an earlier one).
- The coordinator has no payment service there, so the operators are active when they register.

## Commands

The page posts each command as JSON to `http://localhost:8787/command` (`DemoConfig.commandPath`); the runner answers 204 once it is done, or 400 with the reason. What a command changes reaches every open page as events.

| Command | Carried out as |
| --- | --- |
| `setPickup`, `setDropoff` | The person's rider app: where the next ride starts and ends. Refused while the app holds the places fixed: from the request until the ride ends (`placesLocked`) |
| `requestRide` | The person's rider app, after the road check: auto mode (the page's default), or choose mode (`chooseFromBest`) where the rider picks from the ranked options. With `pickup` and `dropoff`, from those places, as the page shows them. Refused while a ride is under way |
| `selectOption`, `cancelRide` | The rider's app, through the task handle (`select`, `cancel`). With the rider on board (the page's "Exit ride"), cancelling is getting out: the taxi stops where it is and is free again, and the next ride starts there |
| `searchAgain` | The rider's app, after a request no taxi took (`noOffers`, the page's "Keep searching"): it requests the same ride at the current places once more, with a search that widens from the nearest taxis again, one batch per assignment round (ADR-017). If no taxi takes it either, the page asks the rider again; nothing is requested without a click |
| `setAnswerWindow` | The zone's owner declares the zone again, same record key, with the new answer window (`declareFeed`) |
| `setRiderAllowed` | The owner of a private zone puts the person's rider on its allowlist or takes it off (`setFeedMember`); the others' pages do not see it |
| `setTimeScale` | 1x to 20x. Every taxi drives at the new speed from the coordinator's next assignment round (in memory `DemoConfig.assignmentIntervalMs`, 10 s at 10x; on a PDS the deployment config's `tasks.assignmentIntervalMs`; at the multiples of it since 1970; ADR-012; at once without rounds), so the offers of one round all count in the same simulated seconds; until then the page shows the new speed waiting. From then on the coordinator's rounds and answer windows keep their simulated length too (`setTimingScale`, ADR-020): a round every 100 s at 1x, 10 s at 10x, 5 s at 20x. On a PDS that needs the coordinator's password (`HIVEMIND_ACCOUNT_PASSWORD`); without it the speed stays 10x. A later command replaces a waiting one |
| `setOperatorSuspended` | The stand-in for the payment service reports an operator's failed payment (the coordinator suspends it, and its taxis lose their access to every feed) or a payment (active again). In memory only; on a PDS the command is refused |

`setAnswerWindow`, `setRiderAllowed`, `setOperatorSuspended` and `setTimeScale` are refused while several people share the demo (People).

## Along the roads

A taxi answers a dispatch in two steps (ADR-013). First a quick estimate (`precision: quick`): straight lines times `roadDistanceFactor`, at the vehicle's speed, without asking the route service. When the coordinator asks the taxis of the best estimates for precise offers (the dispatch's `refine`: as many as the load monitor allows, at most 3 per ride, 200 a minute; `TaskTypeModule.refinement` of the ride), each of them asks the route service how far and how long it is from where it stands to the pickup and on to the dropoff, as the dispatch shows them (coarsened), in one request for the legs' meters and seconds without the way (`RoadRouter.estimate`). Its precise offer takes the pickup ETA from the first leg, the trip's distance and duration from the second, and prices the trip from those. So a ride costs the route service a request for each of the few taxis asked, not for every taxi in reach. Without a route service, the straight estimate is the taxi's precise offer, and it is never asked. When it gets the assignment, it asks again for the exact stops and drives that way: each stretch takes the time the service gives it, with the leg's turns spread over its stretches (divided by `timeScale`), and the ETAs in its progress reports are the legs' times. The page shows the course ahead (`taxiCourse`).

- With a route service of one's own (ADR-023) there is one step, not two. `HIVEMIND_OSRM_URL` in `.env` names an OSRM server's base URL (`http://localhost:5000`; on the server `http://osrm:5000`, `deploy/_deploy.md`, Routes of our own), and the taxis ask it before any other service. It has no rate limit and sends no bill (`unmetered` in `roadRouting`), so nothing is rationed: every taxi asked answers the dispatch with a precise offer along the roads at once, the coordinator ranks roads instead of straight lines and has no one left to ask a second time, and every free taxi gets its round (Free taxis). At most `maxConcurrent` (32) requests are in flight at once; the rest wait their turn. If the server has not answered `offerReserveMs` before the dispatch's `respondBy`, the taxi sends its quick estimate as before, and the coordinator may still ask it for a precise one. OSRM's times are its car profile's on OpenStreetMap's roads, without live traffic. To try it locally, with Docker: `deploy/prepare_osrm.sh` once (San Diego County's roads, into `deploy/data/osrm`), then `docker run --rm -p 127.0.0.1:5000:5000 -v "$PWD/deploy/data/osrm:/data:ro" ghcr.io/project-osrm/osrm-backend osrm-routed --algorithm mld /data/region.osrm`.
- The service is the first of `DemoConfig.roadRouting` that can be used. With `HIVEMIND_OSRM_URL`: the OSRM server it names. With `MAPBOX_ACCESS_TOKEN` in `.env` (a Mapbox account's public token): Mapbox's Directions API with live traffic, at most 300 requests per minute (the router sends one every 210 ms, a margin below that). Without it: FOSSGIS's OSRM at `routing.openstreetmap.de`, the car routing behind openstreetmap.org's directions, at most one request per second (with several taxis answering, the last asks a few seconds after the first). The runner names the service it uses when it starts. Each service's terms ask for a credit on the map, which comes with the course (`taxiCourse`); the token is never logged.
- A precise offer waits for the service only until `offerReserveMs` (`taxi_fleet.json`) before the refinement's `respondBy` (3 s after the quick offers' end); after that, or without an answer, it is estimated as before: straight line times `roadDistanceFactor`, at the vehicle's `speedMetersPerSecond`. At that point the request is called off: one still waiting for its turn is never sent, so it does not hold up the requests after it. A taxi whose straight-line estimate is beyond `maxPickupDistanceMeters` declines without asking (each vehicle's range spans the zones it serves by road, the longest way across them times `roadDistanceFactor`: 130 km in the county, 65 km in central San Diego, 8 km on campus; who comes is up to the coordinator's pre-filter and its matching, not to the taxi); one whose road to the pickup is longer, or to whose pickup or dropoff the service finds no road, declines too, as does one that took a ride while it waited.
- A stop off the road (in a building, a park) gets a roadside point: where the route service meets the road for it. The rider's app (`rider_app.ts`) suggests it as soon as the place is set (`riderPlaces`, `pickupRoadside` and `dropoffRoadside`) and requests the ride with it once it lies at least `DemoConfig.roadsideMinMeters` (15 m) from the place, so the taxi stops at the roadside and its course does not cross the block; the ride keeps where the rider set the place (`riderPickup`, `riderDropoff`). Before it requests the ride, the rider's app (`rider_app.ts`) asks the service for the way from pickup to dropoff: if the pickup or the dropoff lies more than `DemoConfig.maxOffRoadMeters` (500 m) from any road, it does not request the ride and says "No available road found near pickup location" or "… near drop-off location" (`rideRefused`). If the service answers that no road joins the two (Mapbox does so when one lies on an island), the app asks for each stop alone, a route from the stop to itself, to tell which lies too far off; if neither does, it says "No road connects the pickup and drop-off locations". Without an answer from the service it cannot tell, and requests the ride.
- Without internet, or when the service does not answer within `timeoutMs`, the ride drives in straight lines at the vehicle's speed, as before. Tests use no service.
- Another service that answers in OSRM's format is another entry of `roadRouting`; one that answers otherwise is another `RoadRouter` in `simulation/road_routes.ts`. The taxis and the page stay as they are.

## Free taxis

With the page, a taxi that has no ride drives a round (`TaxiFleetConfig.cruise`): it asks the route service once for a way from where it stands through two turning points `radiusMeters` away and back, and drives that way to and fro at `speedFactor` of the roads' speed until its next ride.

A taxi stays in the zone it serves (Map colours; `simulation/home_area.ts`). Each point has a flat edge score per zone: 1 deep inside, falling linearly to 0 over the last `EDGE_MARGIN_METERS` (1 km) to the border, -1 outside; a taxi's score is the best over its zones. That takes one point-in-polygon test and the distance to each edge, for zones of any shape (the demo's are drawn by hand and not convex). Deep inside, the turning points lie in any direction, 120 degrees apart, as before; nearer the border they lean more and more toward the zone's anchor (a point well inside it) and closer together, and a pair is taken only if both score at least 0.3, so the roads between them have room to bend. A taxi checks whether it is still inside every `cruise.homeCheckMs` (30 s at the fleet's `timeScale`, shorter as the simulation runs faster, see At scale); one outside, after a ride or a round whose roads bent out, first drives back in, at the roads' own speed, to the first point toward the anchor that scores 0.5. That way back is not a round and does not count against `maxRounds`, so a taxi never stays out. This costs a few distances per check and no extra route request beyond the way back. So the route service gets one request per taxi when the demo starts and one after each ride, and none while a round lasts; all taxis together get at most `maxRounds` rounds per run, to spare a service that limits or bills its requests (with one of the deployment's own there is no limit, `cruiseRoundsOf` in `demo_network.ts`). After that a free taxi drives the roads it last drove to and fro (its ride's last leg or its last round, if they lie in its zones), without a request; one that has driven nothing along the roads yet stands until its first ride. Without a route service, and headless, the taxis stand still. A taxi answers a call for offers from wherever it is on its round.

A taxi whose ride the rider cancels after the assignment stops at once: `run_demo.ts` sees in the coordinator's protocol log that the task ended and calls `TaxiBehavior.endRide` (a stand-in, see Stand-ins), so the taxi is free for the next call. The page shows it as free from the moment the task ends, as its records say.

## At scale

`--taxis` and `--crowd` make the demo as busy as a city; the load test (`scripts/load/`) runs the same parts without the page, and `docs/Load_Test.md` has what it measured and how far one server goes.

- **Zones.** The public zones (`config/scenario.json`) are downtown San Diego, central San Diego and San Diego County, nested, each with `coversWholeTask`, so every ride starts and ends in the zone it was dispatched into; the campus stays private.
- **Added taxis** (`--taxis`). Each zone of `config/spawn_zones.json` gets its share of them: copies of the vehicles of the first operator that serves the zone, which cruise in that zone (`TaxiConfig.homeZone`), answer dispatches there alone and charge its fares (Fares). A copy starts at a uniform random point of its zone; with a route service it starts on the road nearest that point (one route request, `startsOnRoads`), and a point whose nearest road lies more than `maxOffRoadMeters` (500 m) away, as in the county's wild east, is drawn again, up to four times. With a route service that allows 60 requests a minute, putting 200 copies on the roads adds about three minutes to the start.
- **The crowd** (`crowd.ts`). Each ride's zone is drawn by the riders' shares (`config/spawn_zones.json`); its pickup lies in that zone and its drop-off 1 to 15 km away, anywhere a zone that covers the pickup covers too (`scaled_fleet.ts`, `rideFrom`). With a route service, both are places on a road the demo knows (the taxis' starts and the roads their routes took, `simulation/road_cells.ts`); with no such ride yet, the rider tries again a little later. Without a route service (and in the load test, whose stand-in roads are straight lines) any point of the zone will do. A rider follows the ride to its end, closes the task, pauses for an exponential time around `DemoConfig.crowdPauseMs` (60 s at the fleet's `timeScale`) and asks again. When no taxi took a ride even at the widest search, about half of the riders request it once more after a short pause, with a search that widens from the nearest taxis again; the others give up. The page counts their rides (`crowd`), draws the riders who wait at their pickups in a colour of their own, from the request until their taxi has them on board (`inProgress`) or the ride ends, and rings the taxis on their rides in it (`crowdRiders`); it shows the protocol steps of its own rider only.
- **Waits keep their simulated length.** Waits that stand for simulated time (the crowd's pause, a taxi's home check, the time between status reports) are configured in real time at the fleet's `timeScale` (10×) and last the fleet's time scale over the current one as long (`simulation/time_scale.ts`, `scaledIntervalMs`): 30 s at 10× is 300 s at 1× and 15 s at 20×. The coordinator's rounds and answer windows follow the same way (ADR-020), so the demo behaves alike at every speed, only faster or slower. The load on the network grows with the speed, which is why it stops at 20×.
- **The protocol log.** With a crowd, the runner's observer leaves the offer intake alone (`ObserverConfig.followOfferIntake`): it would read every answer once more than the coordinator does, a fifth of all calls to the PDS. The page's ride then shows no answers and no `firstAnswer` step; in choose mode it shows the options ranked for the rider as the ride's offers, with their taxis offered.
- **Start.** The runner sets up 8 taxis (and 8 riders) at once, and the event stream listens from the start: the page shows how many taxis and riders are online (`setup`) and refuses commands until the demo runs.
- **The page.** Taxi moves go out together, every `moveBatchMs`, so a page gets four updates a second instead of one per taxi per tick.

## Protocol log

The coordinator's `ProtocolObserver` (`core/coordinator/_coordinator.md`, Protocol log) follows the public records and every space with the coordinator's account and reports three kinds of entries; `protocol_steps.ts` puts them in words:

| Entry | Shown as |
| --- | --- |
| `record` | who wrote what where: the request, the call for offers in each zone, each offer or decline, the task state, the signed assignment, each progress report, the calls closed |
| `timing` | when the task reached its next step, in ms since the request (`requested`, `dispatched`, `firstAnswer`, `collected`, `assigned`, `ended`; with a crowd no `firstAnswer`, see At scale) |
| `anomaly` | a record that breaks a rule of the protocol; a correct run has none |

Each step also says who acted (`category`: setup, rider, coordinator, taxi, timing, anomaly), and carries the record and the log entry it comes from, so the page can show them. The demo turns on `includeRecords`, so the log file contains the records themselves (the scenario's places are not personal data). The runner adds the calls it makes (registration, enrollment, allowlists), which are not records. `coordinator_view.ts` reads the same entries for what the page shows of the coordinator's side. The invoices on the page follow the coordinator's default billing plan (`core/coordinator/config/billing_config.ts`) and count the assignments of this run; the fee above the included assignments comes from `billing_rules.ts`. Only the demo sees all of this: no participant can read every space.

## Stand-ins

The parts that do not exist yet are stood in for in the demo only. Each goes away with its work package.

| Stand-in | Where | Replaced by |
| --- | --- | --- |
| Telling a taxi that its ride is over | `run_demo.ts` calls `TaxiBehavior.endRide` when the coordinator's protocol log shows that a task ended while its taxi was still on the ride (the rider cancelled); the taxi stops and is free again | The agent client telling a behavior that its task ended; today a behavior learns it only from its next report being refused |
| In memory, each operator's payment is recorded directly (`BillingRuntime.applyPaymentEvent`), and the page can report a failed one the same way; on a PDS the coordinator runs without payments (`BillingConfig.paymentRequired`) | `demo_connection.ts` | the payment service (`services/payment_service/`) |

## People

Several people can use the demo at once, each with a rider of their own (`user_sessions.ts`):

- **Sign-in.** The page posts the demo's user and password (`DEMO_USER`, default `hivemind`; `DEMO_PASSWORD`, compared in constant time; without a password set, anyone may sign in) and a name for the session to `/session`. A wrong password is answered a second later (`refusalDelayMs`). A name taken already, in any letter case, gets the first free number (Thomas, Thomas1, Thomas2); names hold letters, digits, spaces, dots, dashes and underscores, at most 20. The session is a random token in an HttpOnly, SameSite=Strict cookie (Secure behind HTTPS); `GET /session` says who the cookie is, `DELETE /session` signs out. Without a session the event stream and the commands answer 401. At most `maxUsers` (150) people at once; past that, and while the runner still starts, the sign-in answers 503.
- **A rider each.** Every sign-in creates a new account (`demo-u-` and ten hex digits) and registers it as a requester; no account is ever reused. Its first places are drawn as the crowd's are (a zone by the riders' shares, a pickup on a road the demo knows, a destination 1 to 15 km away), so people do not start on top of each other. After a completed ride, or one they got out of on the way ("Exit ride"), the next one starts where the taxi left them, to a destination drawn the same way (back where they came from if none fits). The session ends when its person signs out, or after 15 minutes without a ride request (`idleMs`) while no ride of theirs runs; its ride is cancelled, its pages learn why (`signedOut`) and, with `PDS_ADMIN_PASSWORD`, its account is deleted (`com.atproto.admin.deleteAccount`). With that password the runner also makes its own invite codes, 50 uses each.
- **Each sees their own.** A person's pages get the shared scene (zones, taxis, operators, the crowd, the time scale) and their own rider: places, ride, refusals, what the coordinator saw of their tasks, their protocol steps and their place on private allowlists. Steps of other people's tasks are not sent to them. Everyone sees where the others wait (`riders`, every 5 s if it changed): the name and the pickup, until their taxi has them on board, never a destination. A command acts on the sender's own rider; a ride is requested from the places the page shows, so a pin moved a moment before counts.
- **Shared mode.** With two people or more present (a page open, or closed less than 15 s ago), settled for 5 s: the crowd stops asking (its riders finish their rides), free taxis drive back into their zones and wait there (`TaxiBehavior.park`), the speed goes to 5x at the next round, and the settings everyone shares lock (answer windows, allowlists, payments, the speed; `presence.lockedReason`). With one, the crowd asks again, the taxis cruise, and the settings open.

## Event stream

`run_demo.ts` serves server-sent events at `http://localhost:8787/events` (`DemoConfig`), takes commands at `/command` and the sign-in at `/session` (People); other paths answer 404. Each event is one JSON object of type `DemoEvent` (`demo_events.ts`):

| Event | When |
| --- | --- |
| `snapshot` | First, to every page that connects: zones (with the page's person's place on private allowlists), operators with their invoices, the billing plan, taxis with their current positions and status, the person's name (`you`), their rider's places, latest ride (or why the rider's app did not request it), what the coordinator saw of their tasks, the latest protocol steps everyone shares and their own, the time scale and the route service, how far the runner is while it starts, the crowd's numbers and its riders who wait at their pickups, who is present and the other people's riders |
| `zone` | A zone changed: its answer window, or whether the rider is on its allowlist |
| `operator` | An operator changed: its status after a simulated payment, or its invoice after one of its taxis was assigned a ride |
| `taxisMoved` | Taxis moved (`TaxiBehavior`'s `onMove`): each taxi that moved in the last `DemoConfig.moveBatchMs` (250 ms), at its latest position, in one event |
| `setup` | While the runner starts: how many taxis are online and how many of the crowd's riders are registered, out of how many; without it once the demo runs, followed by a new `snapshot` |
| `crowd` | The crowd's numbers changed: riders, requests, assigned, completed, no offers, other ends |
| `crowdRiders` | A rider of the crowd started or stopped waiting at the pickup, or learned which taxi comes: every rider who waits now, with the pickup and, once assigned, the taxi |
| `taxiStatus` | What a taxi does changed, as its records show it: idle, offered, assigned, enRoute, arrived, inProgress |
| `taxiCourse` | A taxi starts a leg of its ride: the way ahead, along the roads (with the route service's credit) or straight, and where the current leg ends in it (`onCourse`); without a course once the ride is over |
| `riderPlaces` | The pickup or dropoff of the next ride moved, or the address near one of them, their roadside points, the drive between them or the nearest free taxi's way to the pickup (`waitSeconds`; `run_demo.ts` picks the taxi, the rider app's one route request tells the time) were found |
| `rideRefused` | The rider's app did not request the ride: no road near the pickup or the dropoff (Along the roads) |
| `ride` | The ride changed, as the rider's task handle reports it: phase, ranked options, assigned taxi, the terms of its assignment, latest progress with the arrival time the taxi reported |
| `coordinatorTask` | What the coordinator saw of a task changed: the zones it dispatched into, the taxis its calls for offers name as the search widens (ADR-017), the answers, the phase |
| `step` | A protocol step: a record, a call, a timing or an anomaly (`kind`) |
| `timeScale` | The taxis drive at another speed, or a new speed waits for the next assignment round (`next`) |
| `presence` | How many people use the demo, whether it is shared, and then why the shared settings are locked |
| `riders` | Where the people present wait: each name with the pickup and, once assigned, the taxi; never a destination |
| `signedOut` | Only to the pages of a session that ended (signed out, or idle), with why; the runner then closes them |

The page shows what the rider can read (the ride) apart from what only the coordinator sees and what happens on the protocol (the steps).
