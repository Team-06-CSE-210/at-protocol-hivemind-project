// The Hivemind PDS for the demo deployment: @atproto/pds at the frozen Spaces public beta every
// package of this repository uses (0.6.4, ADR-015), started like services/pds/index.ts in
// bluesky-social/atproto.
// Settings and secrets come from the PDS_* environment variables (pds.env, docker-compose.yml).
import { envToCfg, envToSecrets, PDS, readEnv } from "@atproto/pds";
// P-256 through node:crypto (core/protocol/communication/native_crypto.ts, copied here by
// Dockerfile.pds; Node 24 loads it as TypeScript); HIVEMIND_NATIVE_CRYPTO=0 in pds.env turns it off
import { installNativeCrypto, NATIVE_CRYPTO_NOTE } from "./native_crypto.ts";
// Account databases kept open between requests (core/hivemind_pds/actor_db_pool.ts, copied here by
// Dockerfile.pds); HIVEMIND_DB_POOL=0 in pds.env turns it off
import { DB_POOL_NOTE, installActorDbPool } from "./actor_db_pool.ts";

if (installNativeCrypto()) {
	console.log(NATIVE_CRYPTO_NOTE);
}

const env = readEnv();
const pds = await PDS.create(envToCfg(env), envToSecrets(env));

// A PLC directory inside the deployment (ADR-025) is reached over http at a private address. The
// PDS resolves DIDs through a fetch that refuses both, to keep requests it makes for others away
// from the inside of a network. The directory's address is the operator's own setting, not
// someone else's input, so for an http:// one the PDS's PLC resolver gets the plain fetch, as the
// coordinator's does (core/protocol/communication/network/identity_resolver.ts). Everything
// else the PDS fetches stays guarded
const plcUrl = pds.ctx.cfg.identity.plcUrl;
if (new URL(plcUrl).protocol === "http:") {
	const plcResolver = pds.ctx.idResolver.did.methods.get("plc");
	if (plcResolver === undefined) {
		throw new Error("The PDS has no PLC resolver to point at the own directory");
	}
	plcResolver.fetch = globalThis.fetch;
	console.log(`DIDs are resolved at the deployment's own PLC directory, ${plcUrl}`);
}
const pool = installActorDbPool(pds.ctx.actorStore);
if (pool !== undefined) {
	console.log(DB_POOL_NOTE);
}

// Caddy asks here before it gets a certificate on demand (Caddyfile): yes for the PDS itself and
// for the handles of its accounts, no for anything else. The published PDS images serve this
// route; @atproto/pds 0.6.4 does not, so without it no handle would get a certificate
pds.app.get("/tls-check", async (request, response) => {
	try {
		const { domain } = request.query;
		if (typeof domain !== "string" || domain === "") {
			return response
				.status(400)
				.json({ error: "InvalidRequest", message: "domain is missing" });
		}
		if (domain === pds.ctx.cfg.service.hostname) {
			return response.json({ success: true });
		}
		const isHandleDomain = pds.ctx.cfg.identity.serviceHandleDomains.some(
			(suffix) => domain.endsWith(suffix),
		);
		const account = isHandleDomain
			? await pds.ctx.accountManager.getAccount(domain)
			: null;
		if (!account) {
			return response
				.status(404)
				.json({ error: "NotFound", message: "not a handle on this PDS" });
		}
		return response.json({ did: account.did, handle: account.handle });
	} catch {
		return response.status(500).json({ error: "InternalServerError" });
	}
});

await pds.start();
console.log(`PDS listening on port ${env.port}`);

process.on("SIGTERM", async () => {
	await pool?.closeAll();
	await pds.destroy();
	process.exit(0);
});
