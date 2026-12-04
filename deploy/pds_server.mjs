// The Hivemind PDS for the demo deployment: @atproto/pds at the frozen Spaces alpha every package
// of this repository uses (ADR-001), started like services/pds/index.ts in bluesky-social/atproto.
// Settings and secrets come from the PDS_* environment variables (pds.env, docker-compose.yml).
import { envToCfg, envToSecrets, PDS, readEnv } from "@atproto/pds";

const env = readEnv();
const pds = await PDS.create(envToCfg(env), envToSecrets(env));
await pds.start();
console.log(`PDS listening on port ${env.port}`);

process.on("SIGTERM", async () => {
	await pds.destroy();
	process.exit(0);
});
