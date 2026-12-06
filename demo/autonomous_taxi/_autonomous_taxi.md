# Autonomous taxi demo

One ride end to end (D1, #41), shown on the map in `view/` (D2, #21). `npm run demo` sets up a zone, a taxi operator with three taxis, and a rider, then the rider requests a ride and a taxi drives it. The coordinator (with the services `main()` uses), the SDK clients and `TaxiBehavior` are the real ones. They talk through `AtprotoGateway`, so the same steps run on the in-memory network and on a PDS: the local one of `npm run pds:local`, or a deployed one (`deploy/_deploy.md`). The coordinator's protocol observer logs everything written on the protocol.

| File | What it is |
| --- | --- |
| `run_demo.ts` | Entry point (`npm run demo`): sets up the network, serves the event stream, requests the ride and follows it through the rider's task handle, shows the protocol log |
| `demo_connection.ts` | Where the participants act (`--network`): in memory, with `startInMemoryCoordinator` and its protocol observer in this process; or on a PDS, where the demo accounts log in (or are created) and an observer reads as the coordinator if its password is at hand |
| `demo_network.ts` | The participants and their onboarding in the order of README step 7 (items 2 to 4), the same on either network: the zone (declared with `declareFeed`), the operator and its taxis (each a `HivemindAgent` that verifies its assignments against the coordinator's attestation key), the rider |
| `protocol_steps.ts` | The coordinator's protocol log in words, for the map and the terminal |
| `demo_events.ts` | The event format between the runner and the map (type-only) |
| `config/scenario.json` | The zone (a feed declaration), the operator, and the rider's pickup, dropoff, passengers and selection mode |
| `config/taxi_fleet.json` | The vehicles, the simulation speed (`timeScale`), and how long before an offer is due it stops waiting for a route (`offerReserveMs`) |
| `config/demo_config.ts` | `DemoConfig`: port and path of the event stream, snapshot size, waits and poll intervals in memory and on a PDS, protocol log file, the route services (`roadRouting`), how far from a road a stop may lie (`maxOffRoadMeters`) |
| `simulation/taxi_behavior.ts` | `TaxiBehavior`: how a simulated taxi answers dispatches and drives a ride |
| `simulation/road_routes.ts` | `RoadRouter`: the legs of a ride along the roads, with the time of every stretch; `OsrmRoadRouter` asks a service that answers in OSRM's format (Mapbox, an OSRM server), `routeServiceOf` picks the one to use, `straightRoute` is the fallback |

## Running it

1. `npm run demo` builds and starts the network, then waits for the map.
2. In a second terminal, start the map: `cd view && npm ci && npm run dev`, and open http://localhost:3000 (`view/_view.md`).
3. The ride starts when the map connects. With `timeScale` 10 it takes about two minutes.

| Option (`npm run demo -- …`) | What it does |
| --- | --- |
| `--network memory` | The default: everything in this process, on the in-memory network |
| `--network local` | The local PDS (`npm run pds:local`) and the coordinator started with `npm run coordinator -- --local` (README, steps 5 to 7) |
| `--network <file>` | A deployed PDS and coordinator, from the deployment's config file (`deploy/hivemind.json`, `deploy/_deploy.md`) |
| `--headless` | Runs the ride without waiting for a map and ends with it: exit code 0 if the ride completed and the protocol log shows no anomaly, 2 if it completed but the protocol log was off or did not show the ride's end in time, 1 otherwise |
| `--log <file>` | Appends the protocol log to the file as JSON lines, records included (default: `DemoConfig.protocolLogFile`, none) |

The terminal shows every protocol step either way.

On a PDS:

- The demo accounts (`demo-zone-owner`, `demo-operator`, `demo-taxi-1` …, `demo-rider`, each under the PDS's handle domain) log in with `HIVEMIND_DEMO_PASSWORD`; the first run creates them. A PDS that requires invites needs `HIVEMIND_DEMO_INVITE_CODE`, with one use per account still to be created (six on a fresh PDS: zone owner, operator, three taxis, rider), or `PDS_ADMIN_PASSWORD` to make one.
- The protocol log needs the coordinator's password (`HIVEMIND_ACCOUNT_PASSWORD`): the observer reads every space with the coordinator's account. Without it the demo shows only its own calls and the ride.
- Rides from earlier runs are still in the spaces, and the observer reads them too. They go to the log file; the map and the anomaly count show only this run's ride.
- The coordinator has no payment service there, so the operator is active when it registers.

## Along the roads

A taxi that answers a dispatch asks the route service for the way from where it stands to the pickup and on to the dropoff, as the dispatch shows them (coarsened), in one request. Its offer takes the pickup ETA from the first leg, the trip's distance and duration from the second, and prices the trip from those. When it gets the assignment, it asks again for the exact stops and drives that way: each stretch takes the time the service gives it, with the leg's turns spread over its stretches (divided by `timeScale`), and the ETAs in its progress reports are the legs' times. The map shows the course ahead (`taxiCourse`).

- The service is the first of `DemoConfig.roadRouting` that can be used. With `MAPBOX_ACCESS_TOKEN` in `.env` (a Mapbox account's public token): Mapbox's Directions API with live traffic, at most 300 requests per minute (the router sends one every 210 ms, a margin below that). Without it: FOSSGIS's OSRM at `routing.openstreetmap.de`, the car routing behind openstreetmap.org's directions, at most one request per second (with three taxis answering, the last asks about two seconds after the first). The runner names the service it uses when it starts. Each service's terms ask for a credit on the map, which comes with the course (`taxiCourse`); the token is never logged.
- An offer waits for the service only until `offerReserveMs` (`taxi_fleet.json`) before the dispatch's `respondBy`; after that, or without an answer, it is estimated as before: straight line times `roadDistanceFactor`, at the vehicle's `speedMetersPerSecond`. At that point the request is called off: one still waiting for its turn is never sent, so it does not hold up the requests after it. A taxi whose straight-line estimate is beyond `maxPickupDistanceMeters` declines without asking; one whose road to the pickup is longer, or to whose pickup or dropoff the service finds no road, declines too, as does one that took a ride while it waited.
- A stop off the road (in a park, on a beach) is reached from the nearest road the service finds, the last stretch in a straight line. Before it requests the ride, the rider's app (`run_demo.ts`) asks the service for the way from pickup to dropoff: if the pickup or the dropoff lies more than `DemoConfig.maxOffRoadMeters` (500 m) from any road, it does not request the ride and says "No available road found near pickup location" or "… near drop-off location" (`rideRefused`). If the service answers that no road joins the two (Mapbox does so when one lies on an island), the app asks for each stop alone, a route from the stop to itself, to tell which lies too far off; if neither does, it says "No road connects the pickup and drop-off locations". Without an answer from the service it cannot tell, and requests the ride.
- Without internet, or when the service does not answer within `timeoutMs`, the ride drives in straight lines at the vehicle's speed, as before. Tests use no service.
- Another service that answers in OSRM's format (one's own OSRM server, say) is another entry of `roadRouting`; one that answers otherwise is another `RoadRouter` in `simulation/road_routes.ts`. The taxis and the map stay as they are.

## Protocol log

The coordinator's `ProtocolObserver` (`core/coordinator/_coordinator.md`, Protocol log) follows the public records and every space with the coordinator's account and reports three kinds of entries; `protocol_steps.ts` puts them in words:

| Entry | Shown as |
| --- | --- |
| `record` | who wrote what where: the request, the call for offers in the zone, each offer or decline, the task state, the signed assignment, each progress report, the call closed |
| `timing` | when the task reached its next step, in ms since the request (`requested`, `dispatched`, `firstAnswer`, `collected`, `assigned`, `ended`) |
| `anomaly` | a record that breaks a rule of the protocol; a correct run has none |

The demo turns on `includeRecords`, so the log file contains the records themselves (the scenario's pickup and dropoff are not personal data). The runner adds the calls it makes (`register`, enrollment), which are not records. Only the demo sees all of this: no participant can read every space.

## Stand-ins

The parts that do not exist yet are stood in for in the demo only. Each goes away with its work package.

| Stand-in | Where | Replaced by |
| --- | --- | --- |
| In memory, the operator's payment is recorded directly (`BillingRuntime.applyPaymentEvent`); on a PDS the coordinator runs without payments (`BillingConfig.paymentRequired`) | `demo_connection.ts` | the payment service (`services/payment_service/`) |

## Event stream

`run_demo.ts` serves server-sent events at `http://localhost:8787/events` (`DemoConfig`); other paths answer 404. Each event is one JSON object of type `DemoEvent` (`demo_events.ts`):

| Event | When |
| --- | --- |
| `snapshot` | First, to every map that connects: zones, taxis with their current positions, the ride (or why the rider's app did not request it), and the latest protocol steps |
| `taxiMoved` | A taxi moved (`TaxiBehavior`'s `onMove`) |
| `rideRefused` | The rider's app did not request the ride: no road near the pickup or the dropoff (Along the roads) |
| `taxiCourse` | A taxi starts a leg of its ride: the way ahead, along the roads (with the route service's credit) or straight, and where the current leg ends in it (`onCourse`); without a course once the ride is over |
| `ride` | The ride changed, as the rider's task handle reports it: phase, ranked options, assigned taxi, latest progress |
| `step` | A protocol step: a record, a call, a timing or an anomaly (`kind`) |

The map shows what the rider can read (the ride) next to what happens on the protocol (the steps).
