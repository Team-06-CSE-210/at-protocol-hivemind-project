# Communication

The two implementations of `AtprotoGateway` and `SpaceAuthority` (`interfaces/internal/atproto_gateway.ts`). Everything above them (coordinator, SDK, demo) only sees the interface and does not know which one it got.

- `network/`: talks to real atproto infrastructure (PDS, PLC directory, firehose).
- `in_memory/`: simulates that infrastructure inside one process.

| File | What it is | Used for |
| --- | --- | --- |
| `network/at_gateway_pds.ts` | `PdsGateway`, `PdsSpaceAuthority`: real PDS, PLC directory and firehose on the Spaces public beta pinned in `package.json` | the demo on a real network, `tests/gateway/pds_gateway.test.ts` (in-process PDS from `@atproto/dev-env`) |
| `in_memory/at_protocol_network.ts` | `AtProtocolNetwork`: every PDS, the space hosts and the firehose in one object | unit tests, quick local runs |
| `in_memory/at_gateway_localsim.ts` | `LocalSimGateway`, `LocalSimSpaceAuthority`: one per account, all on one `AtProtocolNetwork` | same |

`tests/gateway/gateway_contract.ts` runs the same tests against both, so they behave alike.

## Behaviour both implementations share

These follow from how the frozen Spaces beta behaves and are tested on both:

- **Writes without access are accepted and stay invisible.** The writer's own PDS takes the write; the space host leaves the writer out, so no reader ever sees it. `putSpaceRecord` therefore never tells you a write was refused. (The in-memory network lists such writes in `hiddenWrites` for tests.)
- **Following a space replays it.** `watchSpace` first delivers every record already in the space as `create`, then new changes. It resolves only once that replay has reached `onChange` (in memory also with `deliveryDelayMs`), so the caller knows the current records right after awaiting it. Exception: a writer that a `RevisionStore` synced before a restart resumes instead (see below).
- **Order per writer, not across writers.** One writer's changes arrive in the order they were made; changes of different writers can interleave in any order.
- **Intermediate states may collapse.** The PDS gateway polls; a record changed several times between two polls arrives only in its latest state. Records must therefore describe a state (as `taskState` and `progress` do), not an event that must not be missed.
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

## Limits

- **Everyone polls.** The beta can push: a reader that passes a `notify` endpoint to `authorizeSpaceSync` is called with `notifySpaceUpdate` for every write. The gateway does not use it yet and polls (`pollIntervalMs`, default 2 s).
- **Operations are not yet checked against the commit's set hash.** Step 5 trusts the operation list once the commit's MAC is valid; step 4 checks everything.
- **A shortened operation log is not handled yet.** The host keeps only recent operations. What `listRepoOps` answers when our last revision is older than what it kept is untested; restarting without a stored revision always works (step 4).
- **`callProcedure` on a real PDS** is covered by the end-to-end ride (`tests/e2e/one_ride.test.ts`), which registers every participant through the coordinator's XRPC server. It needs a service identifier with a fragment, e.g. `did:web:hivemind-network.com#hivemind_coordinator`, which `coordinatorServiceId` (`core/protocol/protocol_config/coordinator_service.ts`) builds from the coordinator's DID; the account's PDS forwards the call (`atproto-proxy` header) with a service-auth token.
