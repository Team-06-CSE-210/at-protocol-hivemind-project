# Hivemind

Hivemind: A Protocol for Communication between Agents & Distributed Systems using the AT Protocol.

People ask for a task, machines offer to do it, and a coordinator picks one. The first application is a ride: a rider asks for one and autonomous taxis bid for it. All of it travels as AT Protocol records. Who takes part is public (agent profiles, feed declarations). Requests, offers and assignments are not: they live in permissioned atproto Spaces that the coordinator controls, and never reach the public firehose.

This repository holds the protocol, the coordinator, the SDK for participants and a taxi demo. The demo runs in one process, on a local PDS, or on a server with a domain.

## How a ride runs

1. The rider writes a request into the request intake space.
2. The coordinator finds the feeds (zones) that cover the pickup and posts a coarsened copy of the request in each one. The copy names the taxis that may answer, the nearest free ones first (ADR-017).
3. Those taxis write an offer or a decline into the offer intake space.
4. At its next assignment round the coordinator ranks the offers and assigns the best one from a taxi that holds no other task (ADR-012, ADR-008). It signs the assignment.
5. The winning taxi is let into the task space, checks the signature, drives, and reports each step there. `completed` ends the task.

`core/coordinator/_coordinator.md` describes each step. `docs/hivemind_architecture.svg` shows all parts in one picture, and `docs/ADR.md` records why they are built this way.

## Guide to the repository

| Folder | What it holds |
| --- | --- |
| `core/` | everything Hivemind runs and owns (`core/_core.md`) |
| `core/protocol/` | message types (lexicons), space policies, task types, interfaces, and the atproto gateways: one for real infrastructure, one in memory |
| `core/coordinator/` | the coordinator: config, library, authentication, data, runtime, `main.ts` |
| `core/hivemind_pds/` | the Hivemind PDS: settings, the local PDS, the PLC directory of our own |
| `services/` | parts the coordinator calls and that can be swapped: matching, routing, spaces, payment (`services/_services.md`) |
| `hivemind_sdk/` | what requesters, agents and organizations use to take part |
| `demo/` | the autonomous taxi demo: runner, simulated taxis and riders, config |
| `view/` | the demo's page: Next.js, React and Leaflet (`view/_view.md`) |
| `tests/` | tests, in folders named after what they test (`tests/_tests.md`) |
| `scripts/` | build and test scripts, the coordinator's identity tools, the load test |
| `deploy/` | the server deployment: Docker Compose, HTTPS, settings (`deploy/_deploy.md`) |
| `docs/` | decisions (`ADR.md`), the style sheet, conventions, the load test, the business case |

Every code folder has an overview named `_<folder>.md`. Read that first. Imports point toward `core/` and never out of it; only `core/coordinator/main.ts` imports from `services/`.

`docs/Hivemind Project Summary.md` is the technical report of what the project built: architecture, protocol, the path of a request, every decision, and how this version differs from the prototype. `docs/Hivemind Glossary.md` and `docs/Hivemind Preliminary Prototype Summary.md` describe that first prototype. They are kept as they were and do not describe this code.

The [offer-routing guide](docs/offer_routing.md) explains the path from feed dispatches to agent
answers and coordinator storage, including record identity, refinement, retries and withdrawal.

## Commands

| Command | What it does |
| --- | --- |
| `npm ci` | installs the pinned packages exactly as locked (ADR-001) |
| `npm run build` | generates the lexicon code and compiles to `dist/` |
| `npm test` | builds in a temporary directory and runs every test, including one ride end to end on in-process PDSes |
| `npm run typecheck` | type-checks without writing `dist/` |
| `npm run check` / `npm run fix` | Biome lint and format: check, or apply the fixes |
| `npm run demo` | builds and runs the taxi demo |
| `npm run pds:local` | starts the local PDS with the coordinator's account |
| `npm run coordinator` | starts the coordinator: `-- --local` for the local PDS, `-- --config <file>` for a deployment |

CI (`.github/workflows/ci.yml`) runs `npm ci`, `npm run check` and `npm test` on pull requests and on pushes to `develop` and `main`, builds the page, and deploys every green push to `develop` to the demo server.

## Run it on your machine

You need Node.js 24 (`.nvmrc`; with nvm: `nvm use`) and a bash shell at the repository root.

### In one process

1. Install and start. The demo builds first, then waits for the page:
   ```
   npm ci
   npm run demo
   ```
2. In a second terminal, start the page:
   ```
   cd view && npm ci && npm run dev
   ```
3. Open http://localhost:3000. Sign in as `hivemind` with any password and a name of your choice.
4. Request a ride in the Ride tab. At the starting speed of 10x it takes about two minutes.

The page has four tabs: Ride (the rider's app next to what only the coordinator sees), Feeds, Operators & billing, and Info (two charts of how recent requests went, then every message type). The terminal prints each protocol step.

| Option (`npm run demo -- …`) | What it does |
| --- | --- |
| `--taxis <n>`, `--crowd <n>` | n taxis in all, and n simulated riders who keep asking for rides |
| `--headless` | runs one ride without the page and exits: 0 if it completed and the log shows no broken rule |
| `--log <file>` | appends the protocol log as JSON lines |
| `--network local` | uses the local PDS and coordinator (below) instead of the in-memory network |

When a second person signs in, the demo switches to shared mode: the crowd stops asking, the speed goes to 5x and the shared settings lock.

### On a local PDS

This is how the demo runs when deployed: a real PDS, the coordinator as its own process.

1. Build, then create `.env` once. The command keeps an existing file:
   ```bash
   npm ci && npm run build
   (
     umask 077
     set -o noclobber
     password=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")') &&
     demo_password=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")') &&
     key=$(node dist/scripts/generate_attestation_key.js) &&
     printf 'HIVEMIND_ACCOUNT_PASSWORD=%s\nHIVEMIND_ATTESTATION_KEY=%s\nHIVEMIND_DEMO_PASSWORD=%s\n' "$password" "$key" "$demo_password" > .env
   )
   ```
2. Terminal 1, the PDS (port 2583) with a PLC directory (2582) and the coordinator's account:
   ```
   npm run pds:local
   ```
3. Terminal 2, the coordinator (port 2590):
   ```
   npm run coordinator -- --local
   ```
4. Terminal 3, the demo. The first run creates its accounts:
   ```
   npm run demo -- --network local
   ```
5. Terminal 4, the page, as above.

What the demo sets up, in this order, each participant with an account of its own:

1. **The zones.** Two feed owners declare their zones as feeds: three public ones that overlap, and a private campus zone. The coordinator creates a feed space for each.
2. **The fleets.** Each operator registers. Each vehicle publishes its agent profile, its operator enrolls it, the owner of the private zone allows it there, and the taxi starts following its zones' feeds.
3. **The rider.** The rider registers as a requester and waits for the page.
4. **The protocol log.** With the coordinator's password from `.env`, an observer reads every space as the coordinator does and shows each step.

Every start of `npm run pds:local` is a new PDS with a new coordinator DID and no accounts, so start the coordinator and the demo again after it. Run `npm run build` after a code change; the three commands run from `dist/`. To stop, press Ctrl+C in each terminal, the page and the demo first.

`npm test` needs none of this. The tests start their own PDSes and make their own keys.

## Run it on a server

`deploy/_deploy.md` walks through a first set-up: DNS, secrets, the coordinator's account, the acceptance check. This section is the map for afterwards: where each setting lives and how to change the way the deployment runs.

Docker Compose in `deploy/` runs six services: `caddy` (HTTPS), `pds`, `plc` (a PLC directory of our own), `coordinator`, `demo` (the runner) and `view` (the page). Two more start only when asked for: `demo-pds` and `osrm`.

### Where the settings live

All of these are in `deploy/` on the server. Git ignores them, and the examples carry no secrets.

| File | What it sets | Copy from |
| --- | --- | --- |
| `.env` | host names, the sign-in's user, which optional services start (`COMPOSE_PROFILES`), which compose files apply (`COMPOSE_FILE`), CPU numbers | `.env.example` |
| `pds.env` | the PDS's settings and secrets, and its PLC directory (`PDS_DID_PLC_URL`) | `core/hivemind_pds/pds.env.example` |
| `coordinator.env` | the coordinator's password and attestation key | `coordinator.env.example` |
| `demo.env` | the sign-in password, the demo accounts' password, the demo's size, the route service | `demo.env.example` |
| `hivemind.json` | the coordinator's and the demo's config: URLs of the PDS, the PLC directory and the coordinator, the firehose, the database | `hivemind.example.json` |

### Ways to deploy

Run the commands in the deployment's `deploy/` folder (`/opt/hivemind/deploy` on the demo server).

| To change | Set | Then run |
| --- | --- | --- |
| The demo's size | in `demo.env`: `HIVEMIND_DEMO_SIZE=default` (30 taxis, 5 riders), `medium` (100, 20) or `large` (200, 40). For other numbers leave it empty and set `HIVEMIND_DEMO_TAXIS` and `HIVEMIND_DEMO_CROWD` | `docker compose up -d --force-recreate demo` |
| Who may sign in | in `demo.env`: `DEMO_PASSWORD` (empty: anyone); in `.env`: `DEMO_USER` | the same |
| Where routes come from | our own OSRM: `./prepare_osrm.sh` once, `COMPOSE_PROFILES=osrm` in `.env`, `HIVEMIND_OSRM_URL=http://osrm:5000` in `demo.env`. Or `MAPBOX_ACCESS_TOKEN` in `demo.env`. With neither, the public OSRM, one request a second | `docker compose up -d` |
| Where identities are registered | nothing by hand | `./use_plc.sh own`, `public` or `status` |
| A second PDS for the demo's accounts | `COMPOSE_PROFILES=demo-pds` and `DEMO_PDS_HOSTNAME` in `.env`, plus the steps in `_deploy.md` | `docker compose up -d` |
| Which cores each service uses | `COMPOSE_FILE` and the `*_CPUS` numbers in `.env` (Cores, below) | `docker compose up -d` |

Two of these need a word.

**Identities.** Every new account registers a `did:plc` at a PLC directory, and so does every person who signs in. The public `plc.directory` refused our server after about 280 new accounts in a few minutes. With `own`, the deployment registers new identities itself and asks the public directory only about older ones (ADR-025). Nobody outside the server can look up identities registered this way, which the demo does not need.

**Size.** A PDS is one Node process and fills one hardware thread. On the demo server (six cores) 400 taxis and 120 riders ran steadily. At 2,000 and 1,200 the PDS and the runner were both full and most requests failed. `docs/Load_Test.md` has earlier measurements. New accounts are created on the first start at a larger size; with the own directory that took about ten minutes for 2,680 of them.

### Updating

A push to `develop` that passes CI deploys itself and rolls back if the services do not answer. By hand, on the server:

```
hivemind-deploy <full commit hash>
DEPLOY_BRANCH=<branch> hivemind-deploy <full commit hash>
```

The second form tests a branch before it is merged. While the server runs a branch, a merge into `develop` replaces it.

### Watching it run

| To see | Run |
| --- | --- |
| which services are up, and for how long | `docker compose ps` |
| the runner: set-up, sign-ins, each protocol step | `docker compose logs -f demo` |
| errors in the last minute, grouped | `docker compose logs --since 1m demo \| grep "Demo error" \| sort \| uniq -c` |
| the coordinator, the PDS, HTTPS | `docker compose logs --tail 50 coordinator` (or `pds`, `caddy`) |
| load per service; one near 100 % has filled its thread | `docker stats --no-stream` |
| a deploy in progress, and past ones | `tail -f /var/log/hivemind-deploy.log` |
| which commit is deployed | `git -C /opt/hivemind log --oneline -1` |
| the PDS's limit on open files and how many it has open | `docker compose exec pds sh -c 'ulimit -n; ls /proc/1/fd \| wc -l'` |

The Info tab of the page shows the same from the protocol's side: how many requests found a taxi, and on which search.

### Restarting cleanly

When the services do not come back by themselves, or after changing several settings at once, stop everything and start it again. Nothing is lost: the settings files, the PDS's data, the coordinator's database and the PLC directory stay where they are.

1. Look at the state first:
   ```
   docker compose ps
   tail -5 /var/log/hivemind-deploy.log
   ```
   If the log shows a deploy still running or rolling back, wait for it to finish.
2. Stop and start. Never add `-v` to `down`: it deletes the data volumes.
   ```
   docker compose down
   docker compose up -d
   ```
3. Follow the runner until `Ready`:
   ```
   docker compose logs -f demo
   ```

This starts the commit that is checked out, with the settings as they are. Rebooting the machine (`reboot`) restarts them too: services that were running start again once Docker is up. After a `docker compose down` they are gone until the next `docker compose up -d`.

After any restart of the PDS, the runner fails a few times with `fetch failed`, and Docker waits up to a minute between tries. It then logs `enrolled …` lines and, some minutes later, `Ready`. If only the runner keeps restarting, stop it, wait a minute and start it: `docker compose stop demo`, then `docker compose up -d demo`.

If the runner still does not get through its start, start it without the protocol log. Rides, the map and sign-ins work as before; the page shows no protocol steps and the speed stays at 10x. The protocol log is the heaviest part of a start, even though it follows only the current session's rides and the riders clear their old requests when the runner starts (ADR-026).

```
docker compose stop demo
sed -i 's/^HIVEMIND_ACCOUNT_PASSWORD=/#HIVEMIND_ACCOUNT_PASSWORD=/' demo.env
sleep 60
docker compose up -d --force-recreate demo
docker compose logs -f demo
```

The log then says `No protocol log: …` near its start. To turn the protocol log on again, undo the change and start the runner once more:

```
sed -i 's/^#HIVEMIND_ACCOUNT_PASSWORD=/HIVEMIND_ACCOUNT_PASSWORD=/' demo.env
docker compose up -d --force-recreate demo
```

### Cores

The PDS, the coordinator and the demo runner are each one Node process. More cores do not make one of them faster, but a core of its own keeps the others off it. `docker-compose.cpus.yml` pins the services for a server with six cores and twelve threads, where Linux numbers the two threads of core n as n and n+6:

| Service | CPUs | Variable in `.env` |
| --- | --- | --- |
| `pds` | 0, 6 | `PDS_CPUS` |
| `demo-pds` | 1, 7 | `DEMO_PDS_CPUS` |
| `coordinator` | 2, 8 | `COORDINATOR_CPUS` |
| `demo` | 3, 9 | `DEMO_CPUS` |
| `caddy`, `view`, `osrm`, `plc` | 4, 5, 10, 11 | `CADDY_CPUS`, `VIEW_CPUS`, `OSRM_CPUS`, `PLC_CPUS` |

On another server:

1. Find the pairs. Two CPUs with the same `CORE` are one physical core:
   ```
   lscpu -e=CPU,CORE
   ```
2. Give one whole core each to `pds`, `demo` and `coordinator`, in that order of need, and let the rest share what is left. With four cores numbered n and n+4, that would be `PDS_CPUS=0,4`, `DEMO_CPUS=1,5`, `COORDINATOR_CPUS=2,6` and `3,7` for the others (an example; we have only run the six-core layout). Set the numbers in `.env`.
3. Turn the pinning on and apply it:
   ```
   echo "COMPOSE_FILE=docker-compose.yml:docker-compose.cpus.yml" >> .env
   docker compose up -d
   ```
4. Check where each service runs:
   ```
   docker inspect -f '{{.Name}} {{.HostConfig.CpusetCpus}}' $(docker compose ps -q)
   ```

To turn the pinning off, remove the `COMPOSE_FILE` line and run `docker compose up -d`: the services then run on every core. On a server with fewer than four cores that is the better choice.

## What the demo stands in for

| Part | State |
| --- | --- |
| payment service | not built. Operators are active as soon as they register (`billing.paymentRequired: false`); the page's billing view charges 2 % of each completed fare |
| rider app | a simulated rider that the page drives; headless, the ride comes from `demo/autonomous_taxi/config/scenario.json` |
| scoring weights of feed owners | not built. Every task is ranked with its task type's default criteria |
| operator admission | anyone who can reach the coordinator registers as an operator; payment is the only gate the design has |

## Keys and passwords

Secrets are read from environment variables only: locally from `.env`, on a server from the files above.

| Variable | What it is |
| --- | --- |
| `HIVEMIND_ACCOUNT_PASSWORD` | password of the coordinator's account. The demo uses it too, for the protocol log |
| `HIVEMIND_ATTESTATION_KEY` | private P-256 key (hex) that signs assignments. Its public half is in the coordinator's DID document |
| `HIVEMIND_DEMO_PASSWORD` | password of the demo's accounts on a PDS |
| `PDS_ADMIN_PASSWORD` | on a server: lets the runner make invite codes and delete a person's rider account when they sign out. Without it, `HIVEMIND_DEMO_INVITE_CODE` |
| `HIVEMIND_OSRM_URL`, `MAPBOX_ACCESS_TOKEN` | optional: where the taxis get their routes |

- Each teammate generates their own local `.env`. Git ignores it; keep `.env.example` free of secrets.
- The local PDS and the coordinator must use the same key. After changing it, restart both.
- Never paste a private key or password into chat, an issue or a shared screen. What the scripts print (URLs, DIDs, the `did:key`) is public.
- Do not put secrets in `~/.bashrc` or on the command line, where the shell history keeps them.
- On a server the key is generated once, on the server, never on a laptop (`deploy/_deploy.md`, step 5).
