# Hivemind PDS

The PDS Hivemind runs itself. It hosts the coordinator's account, under which every Hivemind space lives (the coordinator is the authority of every space), and accounts of participants who have no PDS of their own. Participants with their own PDS never touch it.

It is a stock atproto PDS on the frozen Spaces public beta (`@atproto/pds` 0.6.4, ADR-015); nothing here changes how a PDS works.

| File | Contents |
| --- | --- |
| `pds_config.ts` | Its settings as a config object (`PdsConfig`, `DEFAULT_PDS_CONFIG`). |
| `pds.env.example` | The same settings as the PDS's environment, for the production server. Secrets stay empty here. |
| `invites.ts` | Creates invite codes; accounts need one because `inviteRequired` is on. |
| `start_local.ts` | Development only: a PDS and PLC directory in one process via `@atproto/dev-env`, with the coordinator account and its DID entries (ADR-006). From the command line (`npm run pds:local`) it listens on the ports `main.js --local` and the demo expect: PDS 2583, PLC 2582 (`LOCAL_IDENTITY_CONFIG`). With `-- --demo-pds` a second PDS for the demo's accounts runs beside it on port 2584, handles under `.test2` (ADR-019); `--demo-pds-only` starts that one alone, in a process of its own, beside a running first. |
| `plc_directory.ts` | `startPlcDirectory`: a PLC directory of the deployment's own (ADR-025), `@did-plc/server` on a SQLite file (`SqlitePlcStore`). New identities are registered here in any number; a request about an identity it does not hold is passed on to the upstream directory (`plc.directory`), so the accounts made there stay valid. Started by `deploy/plc_server.mjs`; `deploy/use_plc.sh` switches the deployment to it and back |
| `actor_db_pool.ts` | `installActorDbPool`: keeps each account's SQLite database open between requests (`ActorStore.read`, `transact`, `writeNoTransaction`) instead of opening, reading its schema and closing it for every one, and keeps each connection's statements prepared. Idle connections close after a minute, the least recently used first past 256 (4 per account); deleting an account closes its own. Installed by `start_local.ts` and `deploy/pds_server.mjs` on every PDS they start; `HIVEMIND_DB_POOL=0` turns it off. Opening and closing took a quarter of the PDS's CPU under load (`docs/Load_Test.md`) |
| `coordinator_identity.ts` | Publishes the coordinator's two DID entries in its `did:plc` with a PLC operation the PDS signs; used by `start_local.ts` and `scripts/set_up_coordinator.ts`. |

This folder is small, so its settings live in `pds_config.ts` instead of a `config/` folder (style sheet, section 6).

## Secrets

The admin password, JWT secret and PLC rotation key exist only as environment variables on the server. The coordinator's account password and attestation key are the coordinator's (`core/coordinator/config/environment_config.ts`).

## The coordinator's account in the demo deployment

The demo deployment (`deploy/_deploy.md`) gives the coordinator an ordinary account on this PDS, with a `did:plc` (ADR-011). `scripts/set_up_coordinator.ts` creates it with an invite code and publishes its two DID entries: the PDS signs the PLC operation once it has the token it would mail to the account, which the script reads from the PDS's account database (`account.sqlite` in its data folder, `--pds-data`). On a PDS that sends email, run it without `--pds-data`: it asks the PDS to mail the token and stops; run it again with `--token <token>`. Every request replaces the account's earlier token, so `--token` requests none.

## The coordinator's account in production

The coordinator is `did:web:hivemind-network.com`. This PDS build only accepts a DID it did not create when the request is signed by that DID, so the account is set up once by hand:

1. Generate a bootstrap key and serve a first `did.json` with it as `#atproto`, and the PDS as `#atproto_pds`.
2. Serve the DID at `https://hivemind-network.com/.well-known/atproto-did`, so the handle `hivemind-network.com` resolves to it.
3. Call `com.atproto.server.createAccount` with `did`, handle, email, password and invite code. Authorize it with a service-auth token signed by the bootstrap key: `iss` is the coordinator's DID, `aud` the PDS's DID, `lxm` is `com.atproto.server.createAccount`. The account starts deactivated.
4. Run `scripts/did_document.ts` (it logs in and reads the PDS's keys) and serve its output as the new `did.json`. This replaces the bootstrap key.
5. Call `com.atproto.server.activateAccount` as the account.

Steps 1 to 3 and 5 follow the PDS code (`api/com/atproto/server/createAccount.js` of the frozen alpha; unchanged in the beta). They have not been run against a deployed PDS yet.
