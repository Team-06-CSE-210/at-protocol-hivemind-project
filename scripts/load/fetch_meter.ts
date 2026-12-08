import { writeFileSync } from "node:fs";
import path from "node:path";

// Preload for the load test (node --import ./dist/.../fetch_meter.js): counts every fetch this
// process makes by XRPC method (or host and path), writes (putRecord, deleteRecord) also by
// collection, with the time they took, and writes the counts to $FETCH_METER_DIR/<role>-<pid>.json
// every 5 s and on exit. Not part of the demo.

const directory = process.env.FETCH_METER_DIR;
const role = process.env.FETCH_METER_ROLE ?? "process";

if (directory !== undefined) {
	const counts = new Map<
		string,
		{ calls: number; ms: number; failed: number }
	>();
	const original = globalThis.fetch;
	// A call's body as JSON: text or bytes (as the atproto client sends it), or a request's body
	const jsonBody = async (
		input: Parameters<typeof fetch>[0],
		init: RequestInit | undefined,
	): Promise<Record<string, unknown>> => {
		const body = init?.body;
		const text =
			typeof body === "string"
				? body
				: ArrayBuffer.isView(body)
					? new TextDecoder().decode(body)
					: body === undefined &&
							input instanceof Request &&
							input.body !== null
						? await input.clone().text()
						: undefined;
		try {
			return text === undefined
				? {}
				: (JSON.parse(text) as Record<string, unknown>);
		} catch {
			return {};
		}
	};
	// What a call is about, so the counts tell which records and spaces cost the most: a write's
	// collection, and the kind of space a space call is for (requestIntake, offerIntake, feed, task)
	const detailOf = async (
		input: Parameters<typeof fetch>[0],
		init: RequestInit | undefined,
	): Promise<string | undefined> => {
		const url = new URL(
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url,
		);
		if (!url.pathname.includes(".space.")) {
			return undefined;
		}
		const body = await jsonBody(input, init);
		const space = url.searchParams.get("space") ?? body.space;
		// at:space/<authority>/<space type NSID>/<key>
		const kind =
			typeof space === "string"
				? space.split("/")[2]?.split(".").at(-1)
				: undefined;
		const collection =
			typeof body.collection === "string" ? body.collection : undefined;
		const parts = [
			collection,
			kind === undefined ? undefined : `in ${kind}`,
		].filter((part) => part !== undefined);
		return parts.length === 0 ? undefined : parts.join(" ");
	};
	const keyOf = (input: Parameters<typeof fetch>[0]): string => {
		const url = new URL(
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url,
		);
		const xrpc = url.pathname.match(/\/xrpc\/([^/?]+)/);
		return xrpc ? xrpc[1] : `${url.host}${url.pathname.slice(0, 40)}`;
	};
	globalThis.fetch = async (input, init) => {
		const method = keyOf(input);
		const detail = await detailOf(input, init);
		const key = detail === undefined ? method : `${method} ${detail}`;
		const startedAt = performance.now();
		const entry = counts.get(key) ?? { calls: 0, ms: 0, failed: 0 };
		counts.set(key, entry);
		entry.calls++;
		try {
			const response = await original(input, init);
			if (!response.ok) {
				entry.failed++;
			}
			return response;
		} catch (error) {
			entry.failed++;
			throw error;
		} finally {
			entry.ms += performance.now() - startedAt;
		}
	};
	const file = path.join(directory, `${role}-${process.pid}.json`);
	const dump = () =>
		writeFileSync(
			file,
			JSON.stringify({
				role,
				pid: process.pid,
				at: new Date().toISOString(),
				counts: Object.fromEntries(counts),
			}),
		);
	setInterval(dump, 5_000).unref();
	process.on("exit", dump);
}
