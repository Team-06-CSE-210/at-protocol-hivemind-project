// The deployment's own PLC directory (ADR-025, core/hivemind_pds/plc_directory.ts, copied here by
// Dockerfile.pds; Node 24 loads it as TypeScript): identities registered here are kept in a
// SQLite file, and what it does not know is asked of the upstream directory.
// PLC_PORT: the port to listen on (2582). PLC_DATABASE: the SQLite file (/plc/plc.sqlite).
// PLC_UPSTREAM_URL: the directory that knows the other identities (https://plc.directory); empty:
// none, this directory stands alone.
import { startPlcDirectory } from "./plc_directory.ts";

const port = Number(process.env.PLC_PORT ?? 2582);
const databasePath = process.env.PLC_DATABASE ?? "/plc/plc.sqlite";
const upstreamUrl = process.env.PLC_UPSTREAM_URL ?? "https://plc.directory";

const directory = await startPlcDirectory({
	port,
	databasePath,
	...(upstreamUrl === "" ? {} : { upstreamUrl }),
});
console.log(
	`PLC directory listening on port ${port}: ${directory.count()} identities registered here; ${upstreamUrl === "" ? "no upstream directory" : `others are asked of ${upstreamUrl}`}`,
);

for (const signal of ["SIGTERM", "SIGINT"]) {
	process.on(signal, async () => {
		await directory.close();
		process.exit(0);
	});
}
