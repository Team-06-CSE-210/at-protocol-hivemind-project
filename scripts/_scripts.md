# Scripts

Tools run from the command line, not imported by the coordinator, the SDK or the demo. `build_lexicons.ts` and `test.ts` run from source with Node's type stripping (`npm run lex:build`, `npm test`); the others are compiled to `dist/scripts/` by `npm run build`.

| File | What it does | Run with |
| --- | --- | --- |
| `build_lexicons.ts` | Collects the lexicons from their folders, places each at the path its NSID implies and runs `lex build`; output in `core/protocol/generated/` (not committed) | `npm run lex:build`, part of `build` and `typecheck` |
| `test.ts` | Builds into a temporary folder under `dist/` and runs every `tests/**/*.test.js` there, so stale files in `dist/` never run | `npm test` |
| `generate_attestation_key.ts` | A new P-256 attestation key: the private key (hex) on stdout, its `did:key` on stderr (ADR-006) | `node dist/scripts/generate_attestation_key.js` (README, step 3) |
| `set_up_coordinator.ts` | The coordinator's account on a deployed PDS: creates it if needed and publishes its two DID entries through a PLC operation; safe to run again (ADR-011) | `deploy/_deploy.md`, step 7 |
| `did_document.ts` | The coordinator's did:web document for production, built from the keys the PDS keeps for the account plus the two Hivemind entries (ADR-006) | `core/hivemind_pds/_hivemind_pds.md` |
