# Scripts

Tools run from the command line, not imported by the coordinator, the SDK or the demo. `build_lexicons.ts` and `test.ts` run from source with Node's type stripping (`npm run lex:build`, `npm test`); the others are compiled to `dist/scripts/` by `npm run build`.

| File | What it does | Run with |
| --- | --- | --- |
| `build_lexicons.ts` | Collects the lexicons from their folders, places each at the path its NSID implies and runs `lex build`; output in `core/protocol/generated/` (not committed) | `npm run lex:build`, part of `build` and `typecheck` |
| `test.ts` | Builds into a temporary folder under `dist/` and runs every `tests/**/*.test.js` there, so stale files in `dist/` never run | `npm test` |
| `generate_attestation_key.ts` | A new P-256 attestation key: the private key (hex) on stdout, its `did:key` on stderr (ADR-006) | `node dist/scripts/generate_attestation_key.js` (README, step 3) |
| `set_up_coordinator.ts` | The coordinator's account on a deployed PDS: creates it if needed and publishes its two DID entries through a PLC operation; safe to run again (ADR-011) | `deploy/_deploy.md`, step 7 |
| `did_document.ts` | The coordinator's did:web document for production, built from the keys the PDS keeps for the account plus the two Hivemind entries (ADR-006) | `core/hivemind_pds/_hivemind_pds.md` |
| `load/load_driver.ts` | Load test of the taxi demo: the demo runner's work (participants, protocol log in words, coordinator view, event stream with a page connected) at a chosen size, with the demo's crowd of riders (`--taxis`, `--riders`, `--seconds`, `--think`, `--network`). Measures the process every 5 s and each task's steps; writes one JSON result | `scripts/load/run_pds.sh`, or `node dist/scripts/load/load_driver.js --taxis 50 --riders 20 --seconds 120` in memory |
| `load/load_scenario.ts` | A stand-in route service for the load test that answers at once, so the measurements show the protocol's cost and no route service's limit; with the driver's `--own-routes` the taxis treat it as their own and skip the quick estimate (ADR-023) | imported by `load_driver.ts` |
| `load/fetch_meter.ts` | Preload that counts every call a process makes, by XRPC method, with the time taken (`FETCH_METER_DIR`, `FETCH_METER_ROLE`) | `node --import dist/scripts/load/fetch_meter.js …`, from `run_pds.sh` |
| `load/run_pds.sh` | The load test on a local PDS with the PDS, the coordinator and the driver as three processes, as on the server; samples their CPU and memory, optionally with CPU profiles (`LOAD_PROFILE=1`), with the taxis and riders on a second PDS (`LOAD_DEMO_PDS=1`), or with every offer priced along the stand-in's roads at once, as with a route service of the deployment's own (`LOAD_OWN_ROUTES=1`, ADR-023) | `HIVEMIND_ATTESTATION_KEY=… scripts/load/run_pds.sh <label> <taxis> <riders> <seconds>` after `npm run build` |
| `load/load_summary.ts` | Summary of one or more load test runs: how rides ended, each step's time, CPU and memory per process, calls by method, CPU time by part of the code base (`--profile`), as text or JSON (`--json`) | `node dist/scripts/load/load_summary.js --profile dist/load/<label>` |
