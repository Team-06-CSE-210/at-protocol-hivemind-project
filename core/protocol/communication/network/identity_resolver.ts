import { type DidCache, IdResolver } from "@atproto/identity";

// The identity resolver for a PLC directory, used wherever this repository resolves DIDs on a real
// network. Since the Spaces beta (@atproto/identity 0.5) a resolver fetches through an SSRF-safe
// fetch that refuses http:// and private addresses. The local PLC directory of npm run pds:local
// and of the tests (@atproto/dev-env) is http://localhost, so for an http:// PLC URL the plain
// fetch is used; an https:// one (plc.directory) keeps the safe default.
// Used by: core/coordinator/main.ts, demo/autonomous_taxi/demo_connection.ts,
// scripts/set_up_coordinator.ts, tests

export function identityResolverFor(
	plcUrl: string,
	didCache?: DidCache,
): IdResolver {
	const local = new URL(plcUrl).protocol === "http:";
	return new IdResolver({
		plcUrl,
		...(didCache === undefined ? {} : { didCache }),
		...(local ? { fetch: globalThis.fetch } : {}),
	});
}
