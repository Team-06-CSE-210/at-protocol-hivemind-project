# Deploying the demo

How to run Hivemind on a server with a domain, so the taxi demo runs on a real network: the Hivemind PDS on the Spaces public beta, the coordinator, the demo with its page, where people sign in with a password, and HTTPS in front of all of them. The demo can also run from any machine with `npm run demo -- --network deploy/hivemind.json`. Once the server is set up, every push to `develop` that passes CI deploys itself (Continuous deployment, below).

| File | What it is |
| --- | --- |
| `docker-compose.yml` | The five services: `caddy` (HTTPS), `pds`, `coordinator`, `demo` (the demo runner) and `view` (its map), all but Caddy built from this repository. |
| `Caddyfile` | HTTPS for the PDS, the handles of its accounts (certificates on demand), the coordinator, the demo's page (which signs people in itself) and the PDS's notifications to the demo runner (ADR-016). |
| `Dockerfile.pds`, `pds_server.mjs` | The PDS's image: `@atproto/pds` from the lockfile, so it speaks the same Spaces public beta as the coordinator (`@atproto/pds` 0.6.4, ADR-015). A published atproto image of another version may speak a different Spaces API. `pds_server.mjs` also answers Caddy's `/tls-check`, which this `@atproto/pds` does not serve. |
| `Dockerfile.coordinator` | The coordinator's image: builds the repository, keeps only what `main.js` needs. The demo runner uses it too. |
| `Dockerfile.view` | The map's image: builds `view/` with the event stream's public URL. |
| `ci_deploy.sh` | Deploys one commit and rolls back if the services do not come up; CI runs it (Continuous deployment). |
| `docker-compose.cpus.yml` | Optional: each PDS, the coordinator and the demo runner on a core of their own, on a server with six cores (Pinning the services to cores). |
| `plc_server.mjs` | The deployment's own PLC directory, the `plc` service (A PLC directory of our own, ADR-025). |
| `use_plc.sh` | The switch between `plc.directory` and the own PLC directory: `own`, `public`, `status`. |
| `prepare_osrm.sh` | Optional: downloads the roads of the demo's area and prepares them for a route service of the deployment's own, the `osrm` service (Routes of our own). |
| `.env.example` | Host names and the certificate contact, for `docker compose`. Not secret. |
| `coordinator.env.example` | The coordinator's two secrets, empty. |
| `demo.env.example` | The demo runner's three secrets, and the optional route service (the URL of our own, or a Mapbox token), empty. |
| `hivemind.example.json` | The deployment's config: the coordinator's (`main.js --config`) and the demo's (`demo.handleDomain`). Not secret. |

The PDS's settings and secrets come from `core/hivemind_pds/pds.env.example`. Filled-in copies (`.env`, `pds.env`, `demo-pds.env`, `coordinator.env`, `demo.env`, `demo-access.txt`, `hivemind.json`), the sites enabled in `sites/`, `data/` and `backup/` stay out of git (`.gitignore`).

## What is different from production

- **The coordinator is a `did:plc`** on the Hivemind PDS, not `did:web:hivemind-network.com` (ADR-011). `scripts/set_up_coordinator.ts` creates its account and publishes its two DID entries; nothing has to be served at the domain's root.
- **No payment service:** the coordinator runs with `billing.paymentRequired: false`, so operators are active when they register.
- **The PDS's firehose** feeds the coordinator's index directly (`runtime.firehoseUrl`); no relay is needed, since every demo account lives on this PDS, or on the demo's own PDS, whose firehose the coordinator follows too (`runtime.moreFirehoseUrls`, A PDS for the demo's accounts).
- **Spaces are followed by push** (ADR-016): the PDS calls the coordinator at `https://coordinator.example.org` and the demo runner at `https://demo.example.org` (`--space-notify-url` in `docker-compose.yml`) when a space they follow changes. Both URLs must be reachable from the server itself; Caddy passes the demo's two notification calls to the runner without the demo's password.

## Before you start

- A Linux server with a public IP address, Docker with the compose plugin, and ports 80 and 443 open.
- A domain whose DNS you control. The examples use `example.org`; replace it everywhere.
- On your own machine: this repository, built (`npm ci`, `npm run build`).

Steps 1 to 11 run on the server, in the repository's `deploy/` folder. Each command is on its own line.

## Moving from the Spaces alpha

A server set up before ADR-015 runs the alpha. Its PDS data and the coordinator's database cannot move to the beta: space addresses changed (`at://…/space/…` became `at:space/…`) and so did the PDS's storage of spaces. Start over once, before the first deploy of the beta:

1. Stop everything and keep a copy of what there was:
   ```
   docker compose down
   ```
   ```
   tar czf ~/hivemind-alpha-backup.tgz data hivemind.json *.env
   ```
2. Remove the alpha's data: the PDS's folder and the coordinator's database volume.
   ```
   rm -rf data/pds
   ```
   ```
   docker volume rm hivemind_coordinator-data
   ```
3. Build the new images, then follow steps 6 to 10 again: the PDS starts empty, step 7 creates the coordinator's account anew (a new `did:plc`), step 9 needs a new invite code, and the demo creates its accounts again.

The `.env`, `pds.env`, `coordinator.env`, `demo.env` and `hivemind.json` files stay as they are.

## Moving to the sign-in on the page

A server set up before the demo page signed people in itself had Caddy ask for the password (`DEMO_PASSWORD_HASH` in `.env`). Now the demo runner asks, so it needs the password itself, and the PDS's admin password to make invite codes and delete the riders of ended sessions. Before the first deploy with it, in `deploy/` on the server:

```
echo "DEMO_PASSWORD=$(sed -n 's/^password: //p' demo-access.txt)" >> demo.env
```
```
echo "PDS_ADMIN_PASSWORD=$(sed -n 's/^PDS_ADMIN_PASSWORD=//p' pds.env)" >> demo.env
```

With a PDS for the demo's accounts (below), take `PDS_ADMIN_PASSWORD` from `demo-pds.env` instead. `DEMO_PASSWORD_HASH` in `.env` is no longer read; remove it or leave it.

## 1. DNS

Point four names at the server's IP address (A records, and AAAA records if it has IPv6):

| Name | Why |
| --- | --- |
| `pds.example.org` | the PDS |
| `*.pds.example.org` | the handles of its accounts, e.g. `demo-rider.pds.example.org` |
| `coordinator.example.org` | the coordinator's XRPC server, where the PDS asks who may write to a space |
| `demo.example.org` | the demo's page, where people sign in |

Some DNS providers refuse the wildcard. The demo works without it: the PDS resolves its own accounts' handles. Only apps outside this server cannot verify them.

## 2. Host names

```
cp .env.example .env
```

Edit `.env`: `PDS_HOSTNAME`, `COORDINATOR_HOSTNAME`, `DEMO_HOSTNAME`, and `ACME_EMAIL` (Let's Encrypt writes there about expiring certificates).

The demo page asks for a user (`DEMO_USER` in `.env`, `hivemind`) and a password, and a name for the session. Choose the password, keep it in `demo-access.txt` (only root can read it), and put it in `demo.env`, the demo runner's secrets, whose other values come in step 10:

```
umask 077; printf "user: hivemind\npassword: %s\n" "$(openssl rand -hex 12)" > demo-access.txt
```
```
cp demo.env.example demo.env
```
```
sed -i "s/^DEMO_PASSWORD=.*/DEMO_PASSWORD=$(sed -n 's/^password: //p' demo-access.txt)/" demo.env
```

## 3. The PDS's secrets

```
cp ../core/hivemind_pds/pds.env.example pds.env
```

Fill in the three empty secrets, each with its own value (the third needs `xxd`, e.g. from the `xxd` or `vim-common` package):

```
sed -i "s/^PDS_ADMIN_PASSWORD=.*/PDS_ADMIN_PASSWORD=$(openssl rand -hex 16)/" pds.env
```
```
sed -i "s/^PDS_JWT_SECRET=.*/PDS_JWT_SECRET=$(openssl rand -hex 16)/" pds.env
```
```
sed -i "s/^PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX=.*/PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX=$(openssl ecparam --name secp256k1 --genkey --noout --outform DER | tail --bytes=+8 | head --bytes=32 | xxd --plain --cols 32)/" pds.env
```

`PDS_HOSTNAME`, the port and the data folders are set by `docker-compose.yml`. `PDS_CRAWLERS` asks the Bluesky relay to crawl the PDS, which makes the demo's public records (profiles, feed declarations) visible there; empty it to keep them on this server. The PDS does its key exchanges and signature checks with Node's built-in crypto (`core/protocol/communication/native_crypto.ts`), 5 to 20 times faster than the JavaScript the PDS ships with; `HIVEMIND_NATIVE_CRYPTO=0` in `pds.env` turns that off. It also keeps each account's database open between requests, with its statements prepared (`core/hivemind_pds/actor_db_pool.ts`); `HIVEMIND_DB_POOL=0` turns that off.

## 4. The deployment's config

```
cp hivemind.example.json hivemind.json
```

Replace `example.org` with your domain in all five places. The coordinator's handle (`identity.accountIdentifier`) must end in the PDS's host name.

## 5. The coordinator's secrets

```
cp coordinator.env.example coordinator.env
```
```
docker compose build coordinator
```

Put a password of your choice in `HIVEMIND_ACCOUNT_PASSWORD`, and a new attestation key, generated here on the server, in `HIVEMIND_ATTESTATION_KEY`:

```
docker compose run --rm --no-deps coordinator node dist/scripts/generate_attestation_key.js
```

It prints the private key (hex) for `coordinator.env` and, separately, its public `did:key`. Never copy the private key off the server.

## 6. Start the PDS and HTTPS

The PDS runs as uid 1000 and needs its data folder to be its own:

```
mkdir -p data/pds && chown 1000:1000 data/pds
```
```
docker compose up -d pds caddy
```
```
curl https://pds.example.org/xrpc/_health
```

The answer names the PDS's version. The repository's packages use `0.6.4` (ADR-015); if the PDS reports another version and a later step fails, look here first. The first request can take a few seconds while Caddy gets the certificate.

The script of step 7 runs as root and may leave files in `data/pds` that the PDS cannot open; run the `chown` again after it.

## 7. Set up the coordinator's account

This creates the account (with an invite code from the PDS admin) and publishes its two DID entries. The PLC operation needs the token the PDS would mail to the account; the script reads it from the PDS's data folder.

```
export PDS_ADMIN_PASSWORD="$(sed -n 's/^PDS_ADMIN_PASSWORD=//p' pds.env)"
```
```
docker compose run --rm --no-deps --user root -e PDS_ADMIN_PASSWORD -v "$PWD/data/pds:/pds" coordinator node dist/scripts/set_up_coordinator.js --config /config/hivemind.json --pds-data /pds
```

This takes only the admin password from `pds.env`. Loading the whole file into the shell would also export its `PDS_HOSTNAME`, which overrides the one in `.env` for every later `docker compose` command in this shell. The script runs as root only to read the PDS's database, which the PDS container owns. It ends with the coordinator's DID and its two entries. Running it again changes nothing once both are published; after a new attestation key or service URL it publishes the new entries.

The coordinator reads its key and service URL only when it starts. After publishing new ones, recreate it so it signs with the new key:

```
docker compose up -d --force-recreate coordinator
```

## 8. Start the coordinator

```
docker compose up -d coordinator
```
```
docker compose logs coordinator
```

The log ends with `Coordinator did:plc:... listening on port 2590`. A coordinator that cannot find its entries refuses to start and says which one is missing (ADR-006).

## 9. An invite code for the demo accounts

With `PDS_ADMIN_PASSWORD` in `demo.env` (step 10) the runner makes its own invite codes, fifty uses each, as it needs them, and deletes the rider account of each person who signs in once their session ends; skip this step then. Without it, every person who signs in leaves an account behind, so the code runs out sooner.

The PDS requires invite codes. The demo uses one code for every account it creates, one use each: 24 at the scenario's own size (two zone owners, five operators, sixteen vehicles, the rider), about 43 at `HIVEMIND_DEMO_SIZE=default` (30 taxis and 5 crowd riders, as `demo.env.example` sets it), about 128 at `medium` (100 and 20) and 248 at `large` (200 and 40), or as many as `HIVEMIND_DEMO_TAXIS` and `HIVEMIND_DEMO_CROWD` in `demo.env` make; and one more for every person who signs in, as their accounts stay. So the code below has 100 uses, for the default size and a class's worth of sign-ins; make it with `"useCount": 400` for `large`. A code that runs out stops the demo's setup or refuses the next sign-in; make a new one and put it in `demo.env`:

```
curl -s -u "admin:$PDS_ADMIN_PASSWORD" -H "content-type: application/json" -d '{"useCount": 100}' https://pds.example.org/xrpc/com.atproto.server.createInviteCode
```

Run it in the shell of step 7, which has `PDS_ADMIN_PASSWORD`. Keep the code for step 10. It creates accounts, so treat it like a password.

## 10. The acceptance check (on the server)

The demo runner checks the protocol with the coordinator's account, so it runs here, where that password already is; it never goes onto a laptop. The demo accounts can be driven by one runner at a time: two runners would act as the same taxis at once. Stop the hosted runner (step 11) before any other run, and start it again afterwards:

```
docker compose stop demo
```

1. Fill in `demo.env`: `HIVEMIND_DEMO_PASSWORD`, `PDS_ADMIN_PASSWORD` (from `pds.env`, or `HIVEMIND_DEMO_INVITE_CODE` of step 9 instead) and `HIVEMIND_ACCOUNT_PASSWORD` (the coordinator's, from `coordinator.env`; with it the coordinator's rounds follow the demo's speed, ADR-020). `DEMO_PASSWORD` is there since step 2. The demo password is your choice on a PDS where the demo accounts do not exist yet; once a run created them, every run logs in to them and needs that same password. `MAPBOX_ACCESS_TOKEN` is optional: with a Mapbox account's public token the taxis follow Mapbox's routes with live traffic, without one FOSSGIS's public OSRM. The hosted runner of step 11 uses the same file.
2. One ride, without the map. Exit code 0 means it completed and the protocol log shows no broken rule; 2 means it completed, but the protocol was not checked (the log did not show the ride's end in time); 1 means anything else:
   ```
   docker compose run --rm demo node dist/demo/autonomous_taxi/run_demo.js --network /config/hivemind.json --headless
   ```
3. If the hosted runner was running, start it again:
   ```
   docker compose start demo
   ```

The first run creates the accounts; later runs log in to them. Earlier rides stay in the spaces and in the protocol log file, but not on the map.

The demo can also run from a laptop (`npm run demo -- --network deploy/hivemind.json`, with the server's `hivemind.json`, and in `.env` the demo password of `demo.env` and the invite code), with the hosted runner stopped. Without the coordinator's password it shows only its own calls and cannot check the protocol (exit code 2). The PDS cannot reach a laptop, so its demo accounts poll their spaces (`DemoConfig.pdsPollIntervalMs`); leave out `--space-notify-url` there.

## 11. Host the demo

`demo.env` is filled in since step 10; the coordinator's password in it lets the map show the protocol log. Then:

```
docker compose up -d demo view
```

Open `https://demo.example.org` and sign in with the user and password from `demo-access.txt` and a name for the session. Each person who signs in gets a rider of their own (a new account, `demo-u-…`) and sees only their own rides and protocol steps, and the others' pickups on the map. A name taken already gets a number (Thomas1). A session ends when its person signs out, or after 15 minutes without a ride request while no ride of theirs runs; the runner then deletes the account (with `PDS_ADMIN_PASSWORD`). With two people or more on the page, the simulated riders stop asking (their rides finish), free taxis wait in their zones, the speed goes to 5x and the settings everyone shares lock; with one, all of that comes back. Sessions live in the runner's memory: a stop, restart or deploy signs everyone out first, cancelling their rides and deleting their accounts, within `stop_grace_period` (20 s, `docker-compose.yml`); their pages say so. Only a runner that is killed (out of memory, the server going down) leaves their accounts behind.

To start the demo afresh:

```
docker compose restart demo
```

Wait for `Ready` in `docker compose logs demo` (about 20 seconds, longer for a larger demo) before signing in; until then the sign-in answers how many taxis are ready.

The hosted runner holds the demo accounts while it runs: stop it before the acceptance check or a run from a laptop (step 10). A deploy (Continuous deployment) starts it again.

## A PDS for the demo's accounts (optional)

One PDS is a single Node process and uses one core, however many the server has; with many taxis and riders it is the first thing to fill up (`docs/Load_Test.md`). A second PDS for the demo's accounts (taxis, riders, operators, zone owners) takes their writes, the reads of their records and their delegation tokens; the first keeps the coordinator, its spaces and their authorizations (ADR-019). Nothing changes until all of the steps below are done; a deploy without them runs one PDS as before.

1. DNS: point `demo-pds.example.org` at the server, like the names of step 1. Its accounts' handles (`demo-rider.demo-pds.example.org`) need no records: the demo resolves them on the PDS itself.
2. In `.env`, uncomment `DEMO_PDS_HOSTNAME` and `COMPOSE_PROFILES=demo-pds` and set the host name. The profile makes every `docker compose` command, the deploy's too, include the second PDS.
3. Its settings and secrets, as in step 3, in a file of its own:
   ```
   cp ../core/hivemind_pds/pds.env.example demo-pds.env
   ```
   ```
   sed -i "s/^PDS_ADMIN_PASSWORD=.*/PDS_ADMIN_PASSWORD=$(openssl rand -hex 16)/" demo-pds.env
   ```
   ```
   sed -i "s/^PDS_JWT_SECRET=.*/PDS_JWT_SECRET=$(openssl rand -hex 16)/" demo-pds.env
   ```
   ```
   sed -i "s/^PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX=.*/PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX=$(openssl ecparam --name secp256k1 --genkey --noout --outform DER | tail --bytes=+8 | head --bytes=32 | xxd --plain --cols 32)/" demo-pds.env
   ```
   Empty `PDS_CRAWLERS` there unless the demo's records should reach the Bluesky relay.
4. Its data folder, and Caddy's site for it:
   ```
   mkdir -p data/demo-pds && chown 1000:1000 data/demo-pds
   ```
   ```
   cp sites/demo-pds.caddy.example sites/demo-pds.caddy
   ```
5. Start it and check it answers:
   ```
   docker compose up -d demo-pds caddy
   ```
   ```
   curl https://demo-pds.example.org/xrpc/_health
   ```
6. In `hivemind.json`: `"demo": { "handleDomain": "demo-pds.example.org", "pdsUrl": "https://demo-pds.example.org" }`, and in `"runtime"` `"moreFirehoseUrls": ["ws://demo-pds:2583"]`, so the coordinator indexes the demo's public records (feed declarations, agent profiles) from the second PDS's firehose, inside the server.
7. In `demo.env`, `PDS_ADMIN_PASSWORD` from `demo-pds.env` (not `pds.env`): the demo's accounts now live there, so the runner makes its invite codes and deletes ended sessions' riders there. Without it, an invite code from the second PDS in `HIVEMIND_DEMO_INVITE_CODE`, as in step 9, with its host name.
8. Restart the coordinator and the demo:
   ```
   docker compose up -d coordinator demo
   ```

The demo creates its accounts anew on the second PDS; those on the first stay, unused. To go back, undo step 6 and remove the profile from `.env`.

## A PLC directory of our own (optional)

Every new account is also a new identity (`did:plc`) at a PLC directory. The public one, `plc.directory`, limits how many one server may register: about 280 new accounts within a few minutes were followed by refusals, "Unable to perform PLC operation" in a sign-in and in `docker compose logs demo`. The demo's taxis and riders are synthetic accounts, needed in large numbers to find the system's limits, so the deployment brings a directory of its own (ADR-025). It registers any number of identities at once, and asks `plc.directory` about the ones it does not hold, so the coordinator's account and the accounts made before stay valid.

The service `plc` always runs; it is used once the switch points at it:

```
./use_plc.sh own
```

sets `PDS_DID_PLC_URL` in `pds.env` (and `demo-pds.env`) and `"plcUrl"` in `hivemind.json` to `http://plc:2582` and starts the PDS, the coordinator and the demo runner again. Everyone is signed out for that minute. From then on a larger size (`HIVEMIND_DEMO_TAXIS`, `HIVEMIND_DEMO_CROWD` in `demo.env`) and every sign-in get their accounts at once.

```
./use_plc.sh status
```

says which directory is in use and how many identities the own one holds, and

```
./use_plc.sh public
```

switches back. What to know:

- **Identities registered at the own directory exist only in this deployment.** No one outside (Bluesky's relay and app, another PDS) can resolve them. The demo needs neither.
- **After switching back, the accounts made on the own directory cannot be used**: they still log in, but their identities cannot be resolved. Set the demo's size back to what was made on `plc.directory` before; `use_plc.sh public` says how many identities are affected. They work again after `./use_plc.sh own`.
- **Back it up.** The directory keeps its identities in the `plc-data` volume (`/plc/plc.sqlite`); losing it means making their accounts again. Copy it with the rest (Stop, update, back up): `docker compose stop plc`, then `docker compose run --rm --no-deps --user root -v "$PWD/$backup:/backup" plc sh -c "cp -a /plc /backup/plc"`, then `docker compose start plc`.
- The directory is reachable only from the other containers. `docker compose logs plc` says at its start how many identities it holds.

## Routes of our own (optional)

The demo's taxis ask a route service for every ride and, where they can, for every offer. Mapbox allows 300 requests a minute and bills beyond its free tier; FOSSGIS's public OSRM allows one a second. An OSRM server of the deployment's own (the same open-source engine, BSD licence, on OpenStreetMap's roads) has neither limit and answers in a few milliseconds inside the server, so every offer is priced along the roads (ADR-023; `demo/autonomous_taxi/_autonomous_taxi.md`, Along the roads). Its times are those of OSRM's car profile, without live traffic. Nothing changes until all of the steps below are done; a deploy without them asks Mapbox or FOSSGIS as before.

1. The road data, once (and again whenever the map should be newer). The script downloads San Diego County's roads from `download.openstreetmap.fr` (about 90 MB) and turns them into OSRM's files in `data/osrm` (a few hundred MB, a minute or two):
   ```
   ./prepare_osrm.sh
   ```
   The script uses the image the service will run (`OSRM_IMAGE` in `.env`, step 2): to pin a release, set it before this step, and run the script again after changing it, since OSRM refuses files another version made. Another area: pass the URL of its `.osm.pbf` extract (`./prepare_osrm.sh https://download.geofabrik.de/north-america/us/california/socal-latest.osm.pbf`); the area must hold every zone the taxis serve. OSRM keeps its files in memory, so a larger area needs more of it.
2. In `.env`, uncomment `COMPOSE_PROFILES=osrm` (with a second PDS: `COMPOSE_PROFILES=demo-pds,osrm`). The profile makes every `docker compose` command, the deploy's too, include the route service. `OSRM_IMAGE` there pins OSRM's image to a release (`ghcr.io/project-osrm/osrm-backend:<tag>`); without it, the image's latest.
3. Start it and ask it for a route, from the demo's container (the service has no port outside the server):
   ```
   docker compose up -d osrm
   ```
   ```
   docker compose exec demo node -e 'fetch("http://osrm:5000/route/v1/driving/-117.1611,32.7157;-117.2340,32.8801?overview=false").then((r) => r.json()).then((b) => console.log(b.code, Math.round(b.routes[0].distance), "m"))'
   ```
   It prints `Ok` and the meters from downtown to the campus by road, about 20,000.
4. In `demo.env`: `HIVEMIND_OSRM_URL=http://osrm:5000`.
5. Start the demo runner again, and check which service it names:
   ```
   docker compose up -d demo
   ```
   ```
   docker compose logs demo | grep Routes:
   ```
   `Routes: Self-hosted OSRM at http://osrm:5000`.

After `prepare_osrm.sh` ran again, the service reads the new files once it is created anew: `docker compose up -d --force-recreate osrm`. If the service is down, the taxis fall back to straight-line estimates and straight rides, and the runner's log says so (`Route service (taxis drive in straight lines; …)`). To go back, empty `HIVEMIND_OSRM_URL`, start the demo again and remove the profile from `.env`. `data/osrm` holds nothing of the deployment's own: on another server, run step 1 there instead of copying it.

## Open files

Each PDS, the coordinator and the demo runner may have 65,536 files and connections open at once (`ulimits` in `docker-compose.yml`), where Docker's default is 1,024. The PDS needs it first: it holds about three files for every account database it keeps open and a connection for every request in flight, so with some 500 accounts it is at two thirds of 1,024 when quiet and beyond it when they all log in at once. A Node process past its limit resets every new connection and logs nothing: Caddy's log shows `connection reset by peer` and 502 for the PDS, the PDS's log shows nothing, and the demo runner starts again and again.

The limit of a running service, and how many it has open:

```
docker compose exec pds sh -c 'ulimit -n; ls /proc/1/fd | wc -l'
```

## Pinning the services to cores

Each PDS, the coordinator and the demo runner is one Node process and uses one core, however many the server has. On a server with six cores and twelve threads (a Xeon E-2236, say), `docker-compose.cpus.yml` gives each of them a physical core of its own, both of its threads: the PDS, the second PDS (if there is one), the coordinator and the runner one each, Caddy, the map and the route service (if there is one) the last two. Nothing else changes; without the file in `COMPOSE_FILE` the containers run on every core as before.

1. Which CPU numbers are the two threads of one core:
   ```
   lscpu -e=CPU,CORE
   ```
   Two CPUs with the same `CORE` share it. The defaults assume CPU n and n+6 on core n (0 and 6, 1 and 7, …), as Intel's numbering usually is. Where it differs, set `PDS_CPUS`, `DEMO_PDS_CPUS`, `COORDINATOR_CPUS`, `DEMO_CPUS`, `CADDY_CPUS`, `VIEW_CPUS`, `OSRM_CPUS` and `PLC_CPUS` in `.env` (`.env.example` lists them).
2. Use the file, from now on also in every deploy:
   ```
   echo "COMPOSE_FILE=docker-compose.yml:docker-compose.cpus.yml" >> .env
   ```
3. Start the containers again on their cores:
   ```
   docker compose up -d
   ```
4. Check where each runs:
   ```
   docker inspect -f '{{.Name}} {{.HostConfig.CpusetCpus}}' $(docker compose ps -q)
   ```
5. Measure while people use the demo, or during a load test (`docs/Load_Test.md`). CPU % counts threads, so a pinned service tops out at 200 %; one near 100 % has filled its Node process:
   ```
   docker stats --no-stream
   ```

To undo it, remove the `COMPOSE_FILE` line from `.env` and run `docker compose up -d` again.

## More than one core for the PDS (optional)

A PDS is one Node process and fills one hardware thread, however many CPUs its container has: `docker stats` shows it near 100 % while Caddy answers 502 for the calls it cannot hand over. With `HIVEMIND_PDS_WORKERS` the same PDS runs as that many worker processes, which share its port and its data folder (ADR-026). Host names, accounts and settings stay as they are.

1. In `pds.env`, the number of workers:
   ```
   HIVEMIND_PDS_WORKERS=4
   ```
2. In `.env`, as many CPUs for the service as it has workers (`docker-compose.cpus.yml` gives it two; Pinning the services to cores). On the six-core server the demo's own PDS is not in use, so its core can go to the PDS:
   ```
   PDS_CPUS=0,1,6,7
   ```
3. Start the PDS again. The coordinator and the demo runner log in anew, so start them again too:
   ```
   docker compose up -d --force-recreate pds coordinator demo
   ```
4. Check: the log names each worker, and under load `docker stats` shows the PDS above 100 %:
   ```
   docker compose logs pds | grep -E "worker|listening"
   docker stats --no-stream
   ```

To go back, remove the line from `pds.env` (and `PDS_CPUS` from `.env`) and start the three again. Each worker keeps its own memory and its own open account databases, so count about as much memory per worker as the one PDS used.

## Moving to another server

With the same host names, the accounts keep working: their DIDs name the PDS by its host name, not by its address. Copy the data, then point the names at the new server. Plan for an hour without the demo.

On the new server, as root:

1. Docker with the compose plugin, git, and ports 80 and 443 open. On AlmaLinux (and other RHEL-like systems), Docker comes from Docker's own repository:
   ```
   dnf -y install dnf-plugins-core git policycoreutils-python-utils
   ```
   ```
   dnf config-manager --add-repo https://download.docker.com/linux/rhel/docker-ce.repo
   ```
   ```
   dnf -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
   ```
   ```
   systemctl enable --now docker
   ```
   ```
   firewall-cmd --permanent --add-service=http --add-service=https && firewall-cmd --reload
   ```
   On Ubuntu or Debian, follow Docker's guide for it instead, and skip step 3.
2. The repository, where the deploys expect it:
   ```
   git clone https://github.com/Team-06-CSE-210/at-protocol-hivemind-project.git /opt/hivemind
   ```
3. With SELinux (AlmaLinux): let the containers read and write the deployment's folders, which they mount (`data/pds`, the config files, the demo's config):
   ```
   semanage fcontext -a -t container_file_t "/opt/hivemind(/.*)?"
   ```
   ```
   restorecon -R /opt/hivemind
   ```

On the old server, in `deploy/`:

4. Make a backup as in Stop, update, back up (all six steps), then stop everything for good:
   ```
   docker compose down
   ```
   With a second PDS, copy `data/demo-pds` into the backup folder too, and `demo-pds.env`.

On the new server, in `/opt/hivemind/deploy`:

5. Fetch the backup folder (replace the address and the folder's name):
   ```
   rsync -a root@<old address>:/opt/hivemind/deploy/backup/<folder>/ backup/<folder>/
   ```
   ```
   backup=backup/<folder>
   ```
6. The settings and secrets, the PDS's data and the coordinator's database:
   ```
   cp "$backup"/.env "$backup"/pds.env "$backup"/coordinator.env "$backup"/demo.env "$backup"/demo-access.txt "$backup"/hivemind.json .
   ```
   ```
   mkdir -p data && cp -a "$backup/pds" data/pds && chown -R 1000:1000 data/pds
   ```
   ```
   docker compose run --rm --no-deps --user root -v "$PWD/$backup:/backup:ro" coordinator sh -c "cp -a /backup/coordinator-data/. /data/"
   ```
   With a second PDS, `demo-pds.env` and `data/demo-pds` the same way, and `cp sites/demo-pds.caddy.example sites/demo-pds.caddy`.
7. Point the DNS records of step 1 (and `demo-pds`, if there is one) at the new server's address. Lower their TTL a day before, so the change spreads quickly.
8. The deploy script and CI's key, as in Continuous deployment, steps 1 and 3 (copy the key's line from the old server's `/root/.ssh/authorized_keys`), and in GitHub the new `DEPLOY_HOST` and `DEPLOY_KNOWN_HOSTS`.
9. Deploy the commit the old server ran, or a newer one; it builds, starts and checks everything:
   ```
   hivemind-deploy <full commit hash>
   ```
   Caddy asks Let's Encrypt for new certificates once the names point here; until then HTTPS fails for a few minutes.

## Continuous deployment

Every push to `develop` that passes Check, Build and test, Build the view and the image builds runs the job `Deploy to the demo server` (`.github/workflows/ci.yml`). It logs in with a key that may only run `/usr/local/bin/hivemind-deploy` (`ci_deploy.sh`), which:

1. checks that the commit is on `origin/develop` and waits for any deploy still running,
2. checks the commit out in `/opt/hivemind`, builds the images and restarts what changed (and recreates Caddy if the `Caddyfile` changed, since the running container keeps the old file),
3. waits up to three minutes for the PDS and the coordinator to answer over HTTPS and for the map and the runner to answer in their containers,
4. if a step fails or they do not answer, deploys the previous commit again, so the checkout is back on the last good commit, and fails the job.

Each deploy appends to `/var/log/hivemind-deploy.log` on the server. A deploy restarts the demo runner, so the rides under way end there: their taxis start anew and report as free, and about a minute and a half later the coordinator marks those rides failed and asks the taxis again (ADR-024). The repository's checkout on the server belongs to the deploys: local changes to tracked files are lost at the next one. Settings and secrets stay, since git ignores them.

Setting it up, once:

1. Install the script outside the repository, so a commit cannot change how it deploys:
   ```
   install -m 755 /opt/hivemind/deploy/ci_deploy.sh /usr/local/bin/hivemind-deploy
   ```
   Install it again after it changes.
2. Make a key for CI, on your machine, without a passphrase:
   ```
   ssh-keygen -t ed25519 -N "" -C hivemind-ci-deploy -f hivemind_deploy
   ```
3. On the server, allow that key to run the script and nothing else: add a line to `/root/.ssh/authorized_keys` with `restrict,command="/usr/local/bin/hivemind-deploy" ` before the contents of `hivemind_deploy.pub`.
4. In the repository's GitHub settings, create the environment `demo` and give it three secrets: `DEPLOY_SSH_KEY` (the contents of `hivemind_deploy`), `DEPLOY_HOST` (the server's address) and `DEPLOY_KNOWN_HOSTS` (the output of `ssh-keyscan -t ed25519 <server>`, after checking its fingerprint against the server's). Then delete `hivemind_deploy` from your machine.

To deploy a commit by hand: `hivemind-deploy <full commit hash>` on the server. To deploy from another branch for a test: `DEPLOY_BRANCH=<branch> hivemind-deploy <hash>`.

## Stop, update, back up

- Stop: `docker compose down` (the data stays in `data/pds` and the `coordinator-data` volume).
- Update: a push to `develop` deploys itself (Continuous deployment). By hand: `hivemind-deploy <full commit hash>`.
- Back up into a new folder each time: the six filled-in files with the secrets, `data/pds`, and the coordinator's database (registrations, feed members, tasks) from the `coordinator-data` volume. The services are stopped while their SQLite files are copied, which the containers own, so that copy runs as root:
  ```
  backup="backup/$(date +%Y-%m-%d-%H%M)"
  ```
  ```
  (umask 077 && mkdir -p "$backup" && cp .env pds.env coordinator.env demo.env demo-access.txt hivemind.json "$backup"/)
  ```
  ```
  docker compose stop demo coordinator pds
  ```
  ```
  docker compose run --rm --no-deps --user root -v "$PWD/data/pds:/pds:ro" -v "$PWD/$backup:/backup" coordinator sh -c "cp -a /pds /backup/pds && cp -a /data /backup/coordinator-data"
  ```
  ```
  docker compose start pds coordinator demo
  ```
  The folder holds every secret of the deployment: keep a copy off the server, as safe as the secrets themselves. Losing `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX` means losing control of every DID the PDS created.
