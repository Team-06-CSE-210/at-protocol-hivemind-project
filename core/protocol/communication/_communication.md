# Communication

The two implementations of `AtprotoGateway` and `SpaceAuthority` (`interfaces/internal/atproto_gateway.ts`). Everything above them (coordinator, SDK, demo) only sees the interface and does not know which one it got.

- `network/`: talks to real atproto infrastructure (PDS, PLC directory, firehose).
- `in_memory/`: simulates that infrastructure inside one process.

| File | What it is | Used for |
| --- | --- | --- |
| `network/at_gateway_pds.ts` | `PdsGateway`, `PdsSpaceAuthority`: real PDS, PLC directory and firehose on the Spaces public beta pinned in `package.json` | the demo on a real network, `tests/gateway/pds_gateway.test.ts` (in-process PDS from `@atproto/dev-env`) |
| `network/space_sync.ts` | `SpaceSync`: follows spaces by push for every account of a process, one registration and one read per change (ADR-016); `SpaceNotificationReceiver` routes the space hosts' calls to it | `PdsGateway.watchSpace` with the `sync` option: the coordinator, the demo runner |
| `network/space_notification_server.ts` | The HTTP side of `SpaceNotificationReceiver`: `confirmRegistration` and `notifySpaceUpdate` | the coordinator's XRPC server, the demo runner (own port), tests |
| `native_crypto.ts` | `installNativeCrypto`: the P-256 key exchange, public-key derivation (P-256 and secp256k1), point conversion and signature checks (both curves, strict and malleable) of `@atproto/crypto`, which a PDS runs on every space request, through Node's built-in crypto, with the same results and a fallback to the original; 5 to 20 times faster. Signing stays in JavaScript. `HIVEMIND_NATIVE_CRYPTO=0` turns it off | each process's entry point: the coordinator, the demo runner, the load driver, the local PDS and the deployed one (`deploy/pds_server.mjs`, loaded there as TypeScript); `tests/gateway/native_crypto.test.ts` |
| `in_memory/at_protocol_network.ts` | `AtProtocolNetwork`: every PDS, the space hosts and the firehose in one object | unit tests, quick local runs |
| `in_memory/at_gateway_localsim.ts` | `LocalSimGateway`, `LocalSimSpaceAuthority`: one per account, all on one `AtProtocolNetwork` | same |

`tests/gateway/gateway_contract.ts` runs the same tests against both, so they behave alike.

## Behaviour both implementations share

These follow from how the frozen Spaces beta behaves and are tested on both:

- **Writes without access are accepted and stay invisible.** The writer's own PDS takes the write; the space host leaves the writer out, so no reader ever sees it. `putSpaceRecord` therefore never tells you a write was refused. (The in-memory network lists such writes in `hiddenWrites` for tests.)
- **Following a space replays it.** `watchSpace` first delivers every record already in the space as `create`, then new changes. It resolves only once that replay has reached `onChange` (in memory also with `deliveryDelayMs`), so the caller knows the current records right after awaiting it. Exception: a writer that a `RevisionStore` synced before a restart resumes instead (see below).
- **Order per writer, not across writers.** One writer's changes arrive in the order they were made; changes of different writers can interleave in any order.
- **Intermediate states may collapse.** The PDS gateway reads a writer's operations when notified or polled; a record changed several times before that read arrives only in its latest state. Records must therefore describe a state (as `taskState` and `progress` do), not an event that must not be missed.
- **A refusal rejects `watchSpace`.** No access or no such space: `SpaceAccessDeniedError`. The PDS answers `SpaceNotFound` for both, so they cannot be told apart.
- **`watchPublic` is live only.** It delivers public records written after it started, no backfill.
- **Creating an existing space is refused.** `createSpace` rejects with `SpaceAlreadyExistsError` (the PDS answers `SpaceAlreadyExists`), so a caller that retries can treat it as success.
- **Managed spaces have no member list.** `putMember` on one is refused; access is decided by the managing app.

## How the PDS gateway reads a space

1. Delegation token from the account's own PDS (`com.atproto.space.getDelegationToken`), which vouches that this app acts for the account. Works with an app-password session.
2. Space credential from the space host, the authority's PDS (`com.atproto.space.authorizeSpaceSync`), bound to a P-256 key the gateway creates and keeps. Valid 600 s; renewed a minute early.
3. Writer set from the space host (`com.atproto.space.listWriters`); a writer that left it (`repoRemoved`) is skipped.
4. First sync of a writer: its whole repo as a STAR archive (`com.atproto.space.getRepo`), verified against the commit's MAC and set hash.
5. Later syncs: operations since the last revision (`com.atproto.space.listRepoOps`), the commit of the last page checked by MAC.

Requests after step 2 carry `Authorization: Atproto-Space-Credential …` and an HTTP signature by the bound key (RFC 9421); reads of a repo ask for a MAC with `Accept-Signature`. The signature names the audience: the authority for step 3, the writer for steps 4 and 5, so a request cannot be replayed at another host. MACs are keyed to the writer's `#atproto_kem` key from its DID document, which proves the data comes from the writer's PDS.

With a `RevisionStore`, a watch resumes from the last synced revision after a restart instead of replaying the space.

## When it reads: push, or polling (ADR-016)

With `PdsGatewayOptions.sync`, steps 3 to 5 run when the space host says so. A `SpaceSync` is shared by every account of one process that follows spaces (the demo runner's taxis, riders and protocol log; the coordinator):

- **One registration per space and process.** The first account to follow a space passes `notify {endpoint, token}` to `authorizeSpaceSync`; the space host checks it by calling `com.atproto.space.confirmRegistration` at the endpoint, which echoes its challenge for a token it issued for that space. Every other account asks for its own credential without `notify`: that is its access check. Only one request carries the target, because the space host withdraws the registration a refused request carries; a taxi that lost a task must not cut off the rider in the same process. The registering account renews it with its credential; when it stops following, another account registers again.
- **One read per change.** `com.atproto.space.notifySpaceUpdate` names the writer and its new revision. The `SpaceSync` reads that writer's operations once (step 5) with any account that may read the space, and hands them to every account that follows it. An account that follows later gets the records the process already holds.
- **Lost notifications cost time, not data.** Each notification carries the space's revision and the one before it. One whose predecessor does not arrive within `gapGraceMs` (2 s; they can arrive out of order) makes the `SpaceSync` list the space again; so does `registrationExpired`, after it registered again. Every `resyncIntervalMs` (60 s) each space is listed again anyway.
- **Endpoint.** The space host calls the endpoint through its SSRF-safe client, so it must be a public https URL; a PDS in dev mode (`@atproto/dev-env`, `start_local.ts`) also calls `http://localhost`. The coordinator serves it on its XRPC server (`runtime.spaceNotifyUrl`, by default `identity.serviceUrl`), the demo runner on its own port (`DemoConfig.spaceNotifyPort`, reached at the URL `run_demo.ts --space-notify-url` names).

Without `sync`, every watch polls: steps 3 to 5 every `pollIntervalMs` (2 s by default), per account. That remains for a process the space host cannot reach.

## Limits

- **Operations are not yet checked against the commit's set hash.** Step 5 trusts the operation list once the commit's MAC is valid; step 4 checks everything.
- **A shortened operation log is not handled yet.** The host keeps only recent operations. What `listRepoOps` answers when our last revision is older than what it kept is untested; restarting without a stored revision always works (step 4).
- **`callProcedure` on a real PDS** is covered by the end-to-end ride (`tests/e2e/one_ride.test.ts`), which registers every participant through the coordinator's XRPC server. It needs a service identifier with a fragment, e.g. `did:web:hivemind-network.com#hivemind_coordinator`, which `coordinatorServiceId` (`core/protocol/protocol_config/coordinator_service.ts`) builds from the coordinator's DID; the account's PDS forwards the call (`atproto-proxy` header) with a service-auth token.
