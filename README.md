# at-protocol-hivemind-project

## Repository layout

| Folder | What it holds |
| --- | --- |
| `core/` | everything Hivemind runs and owns (see `core/_core.md`) |
| `core/protocol/` | message types, policies, task types, interfaces and the atproto gateways |
| `core/coordinator/` | the coordinator: config, library, authentication, data, runtime, `main.ts` |
| `core/hivemind_pds/` | settings and tools for the Hivemind PDS |
| `services/` | swappable parts the coordinator calls: `matching_service/`, `routing_service/`, `space_service/`, `payment_service/` (see `services/_services.md`) |
| `hivemind_sdk/` | the SDK requesters, agents and organizations use to take part |
| `demo/` | the autonomous taxi demo |
| `view/` | the demo's map: Next.js (React) and Leaflet, fed by the demo runner (see `view/_view.md`) |
| `tests/` | tests, in folders named after what they test; `tests/e2e/` runs one ride on a real PDS (see `tests/_tests.md`) |
| `scripts/` | build and test scripts and the coordinator's identity tools (see `scripts/_scripts.md`) |
| `deploy/` | the demo deployment: Docker Compose, HTTPS, the deployment's config (see `deploy/_deploy.md`) |
| `docs/` | decisions (`ADR.md`), conventions, the style sheet, glossary, the load test (`Load_Test.md`) and the business case (`Business_Case.md`) |

Every code folder in this table has an overview doc named `_<folder>.md` that also describes its subfolders; `core/protocol/` is described in `core/_core.md`. Imports point toward `core/`, never out of it; only `core/coordinator/main.ts` imports from `services/`.

The [offer-routing guide](docs/offer_routing.md) explains the path from feed dispatches to agent
answers and coordinator storage, including record identity, refinement, retries and withdrawal.

## Commands

| Command | What it does |
| --- | --- |
| `npm ci` | installs the pinned atproto packages exactly as locked (ADR-001) |
| `npm run build` | generates the lexicon code and compiles everything to `dist/` |
| `npm test` | builds in a temporary directory, then runs every test, including the gateway contract, the coordinator's identity and one ride end to end against in-process PDSes |
| `npm run typecheck` | generates the lexicon code and type-checks without writing `dist/` |
| `npm run check` | Biome lint and format check |
| `npm run fix` | applies Biome's fixes |
| `npm run demo` | builds and runs the taxi demo, with its protocol log; `-- --network local` or `-- --network <config file>` runs it on a PDS (`demo/autonomous_taxi/_autonomous_taxi.md`) |
| `npm run pds:local` | starts the local Hivemind PDS with the coordinator's account (step 5 below) |
| `npm run coordinator` | starts the coordinator; `-- --local` for the local PDS, `-- --config <file>` for a deployment (`core/coordinator/_coordinator.md`) |

The [CI workflow](.github/workflows/ci.yml) runs `npm ci`, `npm run check`, and `npm test` with the Node version in `.nvmrc` on pull requests and pushes to `develop` and `main`. Keep shared TypeScript module tests under `tests/` so the repository check runs them automatically. Add a separate job when a module needs a different toolchain or infrastructure, as the view (`view/`, Next.js) has: it installs and builds the view on its own.

## Running the demo

**Quick start.** `npm run demo` runs one ride with the real coordinator, SDK clients and taxi simulation on the in-memory network, and shows every protocol step; add `-- --headless` to run it without the map, `-- --log <file>` to keep the protocol log. How to open the map is in [`demo/autonomous_taxi/_autonomous_taxi.md`](demo/autonomous_taxi/_autonomous_taxi.md).

The steps below run the same demo on a local PDS, with the coordinator as its own process, as it runs when deployed. To run it on a server with a domain, follow [`deploy/_deploy.md`](deploy/_deploy.md); the demo then runs with `--network deploy/hivemind.json` instead of `--network local`.

Run the commands in a bash shell from the repository root. Each long-running part gets its own terminal.

### 1. Install and build

1. Use Node.js 24 (`.nvmrc`; with nvm: `nvm use`).
2. Install the pinned packages:
   ```
   npm ci
   ```
3. Build:
   ```
   npm run build
   ```

Run `npm ci` again whenever `package-lock.json` changes, and `npm run build` after every code change; everything below runs from `dist/`.

### 2. Run the tests (optional)

```
npm test
```

The tests start their own PDSes and make their own keys, so they need no secrets. `tests/e2e/one_ride.test.ts` runs the steps below in one process, on an in-process PDS.

### 3. Create a local `.env`

Run this once from the repository root to generate the coordinator's local account password and P-256 attestation key, and a password for the demo's accounts. The command preserves an existing `.env`.

```bash
(
  umask 077
  set -o noclobber
  password=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")') &&
  demo_password=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")') &&
  key=$(node dist/scripts/generate_attestation_key.js) &&
  printf 'HIVEMIND_ACCOUNT_PASSWORD=%s\nHIVEMIND_ATTESTATION_KEY=%s\nHIVEMIND_DEMO_PASSWORD=%s\n' "$password" "$key" "$demo_password" > .env
)
```

The terminal shows the public `did:key`. See [`.env.example`](.env.example) for the variable names if you already have local credentials; an older `.env` only needs `HIVEMIND_DEMO_PASSWORD` added.

### 4. How the processes read `.env`

`npm run pds:local`, `npm run coordinator` and `npm run demo` load `.env` themselves (Node's `--env-file`). The local PDS and the coordinator must use the same password and key. Existing shell exports take precedence over values in the file.

### 5. Start the local Hivemind PDS (terminal 1)

```
npm run pds:local
```

It starts a PDS on port 2583 and a PLC directory on port 2582, creates the coordinator's account (`coordinator.test`) and publishes its two DID entries: `#hivemind_coordinator` (pointing at `http://localhost:2590`) and `#hivemind_attestation` (the `did:key` from step 3). It prints the coordinator's DID. Leave it running.

Every start is a new PDS with a new DID and no accounts. Its data goes to a randomly named folder in `/tmp`, which is emptied on reboot.

### 6. Start the coordinator (terminal 2)

```
npm run coordinator -- --local
```

It logs in as `coordinator.test`, checks that its DID document carries both entries (it refuses to start otherwise), follows the request and offer intakes and the PDS's firehose, and listens on port 2590 for `register`, `setFeedMember`, `setTimingScale` (its own account only) and the PDS's `checkAccess` calls. It prints `Coordinator did:plc:... listening on port 2590`. Its data stays in memory, like the local PDS's; there is no payment service, so operators are active as soon as they register. Add `--log protocol.jsonl` to write the protocol log.

### 7. Run the demo (terminal 3)

```
npm run demo -- --network local
```

The demo runner plays everyone but the coordinator, each with an account of its own on the local PDS (`demo/autonomous_taxi/_autonomous_taxi.md`):

1. **Accounts.** It logs in as the feed owners (`demo-zone-owner.test`, `demo-campus-owner.test`), the operators (`demo-operator.test` …), one account per vehicle in `demo/autonomous_taxi/config/taxi_fleet.json` (`demo-hivemind-1.test` …) and `demo-rider.test`, all with `HIVEMIND_DEMO_PASSWORD`; the first run on a PDS creates them.
2. **The zones.** The feed owners declare their zones as feeds (`HivemindOrganization.declareFeed`): three public ones that overlap, and a private campus zone. The coordinator indexes them from the firehose and creates their feed spaces.
3. **The fleets.** Each operator registers (`registerAsOperator`, active at once). Each vehicle publishes its agent profile naming its operator and zones (`HivemindAgent.publishProfile`), its operator enrolls it (`enrollAgent`), the owner of a private zone allows it there (`setFeedMember`), and the agent follows its zones' feeds with a `TaxiBehavior` (`HivemindAgent.start`).
4. **The rider.** The rider registers as requester and waits for the page to request a ride.
5. **The protocol log.** With the coordinator's password from `.env`, an observer reads every space as the coordinator does and shows each step.

Add `--headless` to run the scenario's ride at once without the page: the process ends with the ride, exit code 0 if it completed and the protocol log shows no broken rule, 2 if it completed but the protocol could not be checked (no coordinator password in `.env`).

### 8. Open the map (terminal 4)

```
cd view && npm ci && npm run dev
```

Open http://localhost:3000 and request a ride in the Ride tab (`view/_view.md`).

### 9. Watch the ride

1. The rider writes a ride request into the request intake (`HivemindRequester.request`); the PDS asks the coordinator whether it may.
2. The coordinator picks the zones covering the pickup and posts a coarsened copy of the request in each zone's feed space.
3. The taxis answer with offers or declines in the offer intake before the deadline.
4. The coordinator ranks the offers and assigns the best one from a taxi that holds no other task (ADR-008), signed with the attestation key.
5. The winning taxi learns it won when the task space lets it in, checks the signature against `#hivemind_attestation`, declines its other open tasks, drives to the pickup and the dropoff, and reports each step; `completed` ends the task. A taxi that reports nothing within a minute of its assignment loses it again (ADR-010).

The rider follows all of this through the task handle that `request()` returned: `onState` (collecting, then the ranked options in choose mode, assigned, completed), `onAssignment` and `onProgress`; in choose mode it picks an option with `select` (`hivemind_sdk/_hivemind_sdk.md`, Requests and task handles). The page shows the zones and which of them each request went to, the moving taxis, the ride as the rider's app sees it, what only the coordinator sees, the message types, and every protocol step.

### 10. Stop

Press Ctrl+C in each terminal, starting with the map and the demo, then the coordinator, then the PDS.

### What the demo still stands in for

| Part | State |
| --- | --- |
| payment service (`services/payment_service/`) | not built: in memory the demo records the operator's payment directly; on a PDS the coordinator runs with `billing.paymentRequired: false` |
| rider app | a simulated rider (`demo/autonomous_taxi/rider_app.ts`) that the page drives: pickup, destination, request, choice and cancel; headless, the ride comes from `demo/autonomous_taxi/config/scenario.json` |
| feed owners' scoring weights | not built: feed declarations cannot carry weights yet, so every task is ranked with its task type's default criteria (`core/coordinator/library/scoring.ts`) |
| operator admission | with `billing.paymentRequired: false` (the local PDS and the demo deployment), anyone who can reach the coordinator registers as an active operator and enrolls agents; payment is the only gate the design has |

## Keys and passwords

The coordinator has two secrets, both read from environment variables only (`core/coordinator/config/environment_config.ts`). The demo adds three of its own:

| Variable | What it is |
| --- | --- |
| `HIVEMIND_ACCOUNT_PASSWORD` | password of the coordinator's account on the Hivemind PDS; the demo uses it too, on a PDS, for the protocol log |
| `HIVEMIND_ATTESTATION_KEY` | private P-256 key (hex) that signs assignments; its public half is published in the coordinator's DID document |
| `HIVEMIND_DEMO_PASSWORD` | password of the demo's accounts on a PDS (`--network`) |
| `HIVEMIND_DEMO_INVITE_CODE` | only for a PDS that requires invite codes: one code with enough uses for every demo account (`deploy/_deploy.md`, step 9) |
| `HIVEMIND_OSRM_URL` | optional: the base URL of an OSRM server of your own (`http://localhost:5000`); the demo's taxis then take their routes from it, without a rate limit, and price every offer along the roads (`demo/autonomous_taxi/_autonomous_taxi.md`, Along the roads; ADR-023). Comes before the token below |
| `MAPBOX_ACCESS_TOKEN` | optional: a Mapbox account's public token; the demo's taxis then take their routes from Mapbox, with live traffic, instead of the public OSRM service (`demo/autonomous_taxi/_autonomous_taxi.md`, Along the roads) |

Locally:

- Each teammate generates their own local credentials in `.env`.
- `start_local.js` publishes the key it is started with. After changing the key, restart it. The coordinator must use the same key, or it refuses to start.

Always:

- Git ignores the local `.env`. Keep `.env.example` free of secrets.
- Never paste the private key into chat, issues or a shared screen. What the scripts print (URLs, DIDs, the `did:key`) is public.
- Don't put the secrets in `~/.bashrc` or type them on the command line, where your shell history keeps them.

On a server the key is generated once, on the server or in the team's secret store, never on a laptop. The demo deployment's coordinator is a did:plc set up by `scripts/set_up_coordinator.ts` (ADR-011, `deploy/_deploy.md`); the production did:web account is described in ADR-006 (`docs/ADR.md`) and in `core/hivemind_pds/_hivemind_pds.md`.
