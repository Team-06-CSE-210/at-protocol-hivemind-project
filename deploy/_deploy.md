# Deploying the demo

How to run Hivemind on a server with a domain, so the taxi demo runs on a real network: the Hivemind PDS on the Spaces alpha, the coordinator, and HTTPS in front of both. The demo itself then runs from any machine with `npm run demo -- --network deploy/hivemind.json`.

| File | What it is |
| --- | --- |
| `docker-compose.yml` | The three services: `caddy` (HTTPS), `pds` (the atproto image the team checked with `spacesAlpha`, pinned by digest), `coordinator` (built from this repository). |
| `Caddyfile` | HTTPS for the PDS, the handles of its accounts (certificates on demand) and the coordinator. |
| `Dockerfile.coordinator` | The coordinator's image: builds the repository, keeps only what `main.js` needs. |
| `.env.example` | Host names and the certificate contact, for `docker compose`. Not secret. |
| `coordinator.env.example` | The coordinator's two secrets, empty. |
| `hivemind.example.json` | The deployment's config: the coordinator's (`main.js --config`) and the demo's (`demo.handleDomain`). Not secret. |

The PDS's settings and secrets come from `core/hivemind_pds/pds.env.example`. Filled-in copies (`.env`, `pds.env`, `coordinator.env`, `hivemind.json`), `data/` and `backup/` stay out of git (`.gitignore`).

## What is different from production

- **The coordinator is a `did:plc`** on the Hivemind PDS, not `did:web:hivemind-network.com` (ADR-011). `scripts/set_up_coordinator.ts` creates its account and publishes its two DID entries; nothing has to be served at the domain's root.
- **No payment service:** the coordinator runs with `billing.paymentRequired: false`, so operators are active when they register.
- **The PDS's firehose** feeds the coordinator's index directly (`runtime.firehoseUrl`); no relay is needed, since every demo account lives on this PDS.

## Before you start

- A Linux server with a public IP address, Docker with the compose plugin, and ports 80 and 443 open.
- A domain whose DNS you control. The examples use `example.org`; replace it everywhere.
- On your own machine: this repository, built (`npm ci`, `npm run build`).

Steps 1 to 9 run on the server, in the repository's `deploy/` folder; step 10 runs on your machine. Each command is on its own line.

## 1. DNS

Point three names at the server's IP address (A records, and AAAA records if it has IPv6):

| Name | Why |
| --- | --- |
| `pds.example.org` | the PDS |
| `*.pds.example.org` | the handles of its accounts, e.g. `demo-rider.pds.example.org` |
| `coordinator.example.org` | the coordinator's XRPC server, where the PDS asks who may write to a space |

## 2. Host names

```
cp .env.example .env
```

Edit `.env`: `PDS_HOSTNAME`, `COORDINATOR_HOSTNAME`, and `ACME_EMAIL` (Let's Encrypt writes there about expiring certificates).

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

`PDS_HOSTNAME`, the port and the data folders are set by `docker-compose.yml`. `PDS_CRAWLERS` asks the Bluesky relay to crawl the PDS, which makes the demo's public records (profiles, feed declarations) visible there; empty it to keep them on this server.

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

```
docker compose up -d pds caddy
```
```
curl https://pds.example.org/xrpc/_health
```

The answer names the PDS's version. The repository's packages use `0.0.0-spaces-alpha-20261105160032` (ADR-001); if the PDS reports another version and a later step fails, look here first. The first request can take a few seconds while Caddy gets the certificate.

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

The PDS requires invite codes. The demo uses one code for every account it creates, one use each: six for the scenario (zone owner, operator, three taxis, rider). Ten leave room for a larger fleet:

```
curl -s -u "admin:$PDS_ADMIN_PASSWORD" -H "content-type: application/json" -d '{"useCount": 10}' https://pds.example.org/xrpc/com.atproto.server.createInviteCode
```

Run it in the shell of step 7, which has `PDS_ADMIN_PASSWORD`. Keep the code for step 10. It creates accounts, so treat it like a password.

## 10. Run the demo against the deployment (your machine)

1. Copy the server's `deploy/hivemind.json` to the same place in your clone. It holds no secrets.
2. In your `.env`, set `HIVEMIND_DEMO_PASSWORD` (a password for the demo accounts, your choice), `HIVEMIND_DEMO_INVITE_CODE` (step 9) and `HIVEMIND_ACCOUNT_PASSWORD` (the coordinator's password, from `coordinator.env`). The last one lets the demo read the protocol log; without it the demo shows only its own calls and cannot check the protocol.
3. The acceptance check: one ride, without the map. Exit code 0 means it completed and the protocol log shows no broken rule; 2 means it completed, but the protocol was not checked (no `HIVEMIND_ACCOUNT_PASSWORD`, or the log did not show the ride's end in time).
   ```
   npm run demo -- --network deploy/hivemind.json --headless
   ```
4. With the map: run the demo without `--headless`, and the view as described in `view/_view.md`.

The first run creates the accounts; later runs log in to them. Earlier rides stay in the spaces and in the protocol log file, but not on the map.

## Stop, update, back up

- Stop: `docker compose down` (the data stays in `data/pds` and the `coordinator-data` volume).
- Update after a merge: `git pull`, then `docker compose build coordinator` and `docker compose up -d coordinator`.
- Back up into a new folder each time: the four filled-in files with the secrets, `data/pds`, and the coordinator's database (registrations, feed members, tasks) from the `coordinator-data` volume. The services are stopped while their SQLite files are copied, which the containers own, so that copy runs as root:
  ```
  backup="backup/$(date +%Y-%m-%d-%H%M)"
  ```
  ```
  (umask 077 && mkdir -p "$backup" && cp .env pds.env coordinator.env hivemind.json "$backup"/)
  ```
  ```
  docker compose stop coordinator pds
  ```
  ```
  docker compose run --rm --no-deps --user root -v "$PWD/data/pds:/pds:ro" -v "$PWD/$backup:/backup" coordinator sh -c "cp -a /pds /backup/pds && cp -a /data /backup/coordinator-data"
  ```
  ```
  docker compose start pds coordinator
  ```
  The folder holds every secret of the deployment: keep a copy off the server, as safe as the secrets themselves. Losing `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX` means losing control of every DID the PDS created.
