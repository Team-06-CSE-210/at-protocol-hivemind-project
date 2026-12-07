# Tests

`npm test` (`scripts/test.ts`) builds everything into a temporary folder and runs every `*.test.ts` below with Node's test runner. The folders mirror what they test; files without `.test` are shared helpers.

| Folder | What it tests | Shared helpers |
| --- | --- | --- |
| `coordinator/` | the coordinator by its subfolders (`authentication/`, `data/`, `library/`, `runtime/`), its command line (`coordinator_start.test.ts`) and its published DID document on a real PDS (`published_identity.test.ts`) | `fixtures.ts` (DIDs, records, fakes), `data/stores_contract.ts` (one contract for both stores), `authentication/service_jwt.ts` |
| `gateway/` | both `AtprotoGateway`s against one contract: in memory, and `PdsGateway` against an in-process PDS | `gateway_contract.ts` |
| `services/` | matching, routing and the space service | `space_service/space_policies.ts` |
| `hivemind_sdk/` | the SDK clients: requester, agent (offers and assignments), organization, attestation verifier | `offer_routing_world.ts` |
| `hivemind_pds/` | tools for the Hivemind PDS (`core/hivemind_pds/`) | |
| `applications/` | task type modules against the conformance checks, and the taxi demo: behavior, its routes along the roads (with a fake route service), one ride in memory, the demo's connection, and the runner's parts behind the page: the rider's app (road check with a fake route service, rides on the in-memory network), the page's commands, the event stream over HTTP on this machine, the coordinator's view of the protocol log, the address lookup (with a fake service) | `task_type_conformance.ts`, `autonomous_taxi/scenario_ride.ts` |
| `e2e/` | one ride on a real PDS and PLC directory, with the coordinator as `main.js` runs it (T1) | |

Tests that need a PDS start their own in-process PDS and PLC directory (`@atproto/dev-env`) with keys made for the test, so none needs secrets or internet access. Deadlines and retries are tested on a `ManualClock`; the ride tests run in real time with a sped-up taxi simulation.
