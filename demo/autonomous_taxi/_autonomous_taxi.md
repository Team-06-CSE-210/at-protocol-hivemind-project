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
| `config/taxi_fleet.json` | The vehicles and the simulation speed (`timeScale`) |
| `config/demo_config.ts` | `DemoConfig`: port and path of the event stream, snapshot size, waits and poll intervals in memory and on a PDS, protocol log file |
| `simulation/taxi_behavior.ts` | `TaxiBehavior`: how a simulated taxi answers dispatches and drives a ride |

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
| `snapshot` | First, to every map that connects: zones, taxis with their current positions, the ride, and the latest protocol steps |
| `taxiMoved` | A taxi moved (`TaxiBehavior`'s `onMove`) |
| `ride` | The ride changed, as the rider's task handle reports it: phase, ranked options, assigned taxi, latest progress |
| `step` | A protocol step: a record, a call, a timing or an anomaly (`kind`) |

The map shows what the rider can read (the ride) next to what happens on the protocol (the steps).
