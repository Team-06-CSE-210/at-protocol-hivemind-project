import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Summary of load test runs (run_pds.sh): for each run folder, how the rides ended, the time
// each step of a task took, the CPU and memory of each process, the calls by method, and with
// --profile where the CPU time went by part of the code base (LOAD_PROFILE=1 runs). With --json,
// the same as JSON, one object per run, for charts. Not part of the demo.
//
//   node dist/scripts/load/load_summary.js [--profile] [--json] <run folder>...

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The processes: the PDS, the demo's own PDS where there is one (LOAD_DEMO_PDS), the
// coordinator, and the driver
const ROLES = ["pds", "demopds", "coordinator", "demo"] as const;
// CPU samples count from this long after the setup, when the riders ask for rides
const SETTLE_SECONDS = 10;
// Methods and functions listed, the busiest
const TOP_METHODS = 20;
const TOP_FUNCTIONS = 15;
// Where CPU time goes, by the first part of a function's file that matches; in order
const PARTS: [string, string][] = [
	["core/coordinator/runtime/task_runner", "coordinator: task runner"],
	["core/coordinator/runtime/protocol_observer", "observer"],
	["core/coordinator/runtime", "coordinator: other runtime"],
	["core/coordinator", "coordinator: other"],
	["services/", "services"],
	["core/protocol/communication/network", "PDS gateway and space sync"],
	["core/protocol/communication", "communication"],
	["core/protocol/generated", "lexicon validation"],
	["core/protocol", "protocol"],
	["hivemind_sdk", "SDK (taxis, riders)"],
	["demo/autonomous_taxi/simulation", "demo: taxi simulation"],
	["demo/autonomous_taxi/event_stream", "demo: event stream"],
	["demo/autonomous_taxi", "demo: other"],
	["scripts/load", "load driver"],
	["@atproto/lex", "lexicon validation"],
	["@atproto/lexicon", "lexicon validation"],
	["@atproto/crypto", "crypto"],
	["@noble", "crypto"],
	["@atproto/space", "atproto spaces"],
	["@atproto/pds", "PDS"],
	["@atproto", "atproto, other"],
	["better-sqlite3", "SQLite"],
	["kysely", "SQLite"],
	["node_modules", "other packages"],
	["node:internal/streams", "node: streams and HTTP"],
	["node:_http", "node: streams and HTTP"],
	["node:internal/http", "node: streams and HTTP"],
	["node:", "node: other"],
];

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Types
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

interface Spread {
	count: number;
	p50?: number;
	p90?: number;
	max?: number;
}

// What load_driver.ts writes
interface DriverResult {
	label: string;
	taxis: number;
	riders: number;
	seconds: number;
	setupMs: number;
	counters: Record<string, number>;
	milestones: Record<string, Spread>;
	rider: { assignedMs: Spread; endedMs: Spread };
}

interface CpuProfile {
	nodes: {
		id: number;
		callFrame: { functionName: string; url: string; lineNumber: number };
	}[];
	samples: number[];
	timeDeltas: number[];
}

interface RunSummary {
	label: string;
	taxis: number;
	riders: number;
	seconds: number;
	setupSeconds: number;
	rides: Record<string, number>;
	// Per step of a task, ms since the request: [count, median, 90th percentile]
	steps: Record<string, [number, number, number]>;
	rider: Record<string, [number, number, number]>;
	// Per process: cores in use (mean and highest sample) and the highest resident memory, MB
	processes: Record<
		string,
		{ cores: number; peakCores: number; rssMb: number }
	>;
	// Calls the coordinator and the driver made, by method: [calls, failed, mean ms]
	calls: number;
	callsPerMinute: number;
	methods: Record<string, [number, number, number]>;
	// Per process, CPU seconds by part of the code base (--profile)
	profile?: Record<string, Record<string, number>>;
	topFunctions?: Record<string, string[]>;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Summary
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

function summarize(folder: string, withProfile: boolean): RunSummary {
	const result = JSON.parse(
		readFileSync(path.join(folder, "result.json"), "utf8"),
	) as DriverResult;
	const spread = (value: Spread): [number, number, number] => [
		value.count,
		Math.round(value.p50 ?? 0),
		Math.round(value.p90 ?? 0),
	];
	const summary: RunSummary = {
		label: result.label,
		taxis: result.taxis,
		riders: result.riders,
		seconds: result.seconds,
		setupSeconds: Math.round(result.setupMs / 100) / 10,
		rides: Object.fromEntries(
			[
				"requests",
				"assigned",
				"completed",
				"noOffers",
				"otherEnds",
				"errors",
				"anomalies",
				"events",
				"sseBytes",
			].map((name) => [name, result.counters[name] ?? 0]),
		),
		steps: Object.fromEntries(
			Object.entries(result.milestones).map(([name, value]) => [
				name,
				spread(value),
			]),
		),
		rider: {
			assigned: spread(result.rider.assignedMs),
			ended: spread(result.rider.endedMs),
		},
		processes: cpuOf(
			folder,
			result.setupMs / 1000 + SETTLE_SECONDS,
			result.setupMs / 1000 + result.seconds,
		),
		calls: 0,
		callsPerMinute: 0,
		methods: {},
	};
	// Calls of the coordinator and the driver; the PDSes' own (to the PLC, to each other) are left
	// out
	const methods = new Map<string, [number, number, number]>();
	const meterFolder = path.join(folder, "meter");
	for (const file of existsSync(meterFolder) ? readdirSync(meterFolder) : []) {
		if (file.startsWith("pds") || file.startsWith("demopds")) {
			continue;
		}
		const { counts } = JSON.parse(
			readFileSync(path.join(meterFolder, file), "utf8"),
		) as {
			counts: Record<string, { calls: number; failed: number; ms: number }>;
		};
		for (const [method, { calls, failed, ms }] of Object.entries(counts)) {
			const key = method.startsWith("com.") ? method : "PLC and other";
			const total = methods.get(key) ?? [0, 0, 0];
			methods.set(key, [total[0] + calls, total[1] + failed, total[2] + ms]);
		}
	}
	summary.calls = [...methods.values()].reduce(
		(sum, [calls]) => sum + calls,
		0,
	);
	summary.callsPerMinute = Math.round(
		summary.calls / ((result.setupMs / 1000 + result.seconds) / 60),
	);
	summary.methods = Object.fromEntries(
		[...methods]
			.sort(([, a], [, b]) => b[0] - a[0])
			.slice(0, TOP_METHODS)
			.map(([method, [calls, failed, ms]]) => [
				method,
				[calls, failed, Math.round(ms / Math.max(calls, 1))],
			]),
	);
	if (withProfile) {
		summary.profile = {};
		summary.topFunctions = {};
		for (const role of ROLES) {
			const profile = profileOf(folder, role);
			if (profile !== undefined) {
				summary.profile[role] = profile.parts;
				summary.topFunctions[role] = profile.functions;
			}
		}
	}
	return summary;
}

// Cores in use and memory per process, from cpu.csv, while the riders ask for rides
function cpuOf(
	folder: string,
	fromSecond: number,
	toSecond: number,
): RunSummary["processes"] {
	const file = path.join(folder, "cpu.csv");
	if (!existsSync(file)) {
		return {};
	}
	const rows = readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.slice(1)
		.map((line) => {
			const [t, role, cores, rss] = line.split(",");
			return { t: Number(t), role, cores: Number(cores), rss: Number(rss) };
		});
	return Object.fromEntries(
		ROLES.filter((role) => rows.some((row) => row.role === role)).map(
			(role) => {
				const own = rows.filter((row) => row.role === role);
				const running = own.filter(({ t }) => t > fromSecond && t <= toSecond);
				const cores = running.map((row) => row.cores);
				return [
					role,
					{
						cores: round2(
							cores.reduce((sum, value) => sum + value, 0) /
								Math.max(cores.length, 1),
						),
						peakCores: round2(Math.max(0, ...cores)),
						rssMb: Math.max(0, ...own.map((row) => row.rss)),
					},
				];
			},
		),
	);
}

// Self time by part of the code base in a process's CPU profiles, seconds, and the busiest
// functions
function profileOf(
	folder: string,
	role: string,
): { parts: Record<string, number>; functions: string[] } | undefined {
	const profileFolder = path.join(folder, `profile-${role}`);
	if (!existsSync(profileFolder)) {
		return undefined;
	}
	const parts = new Map<string, number>();
	const functions = new Map<string, number>();
	for (const file of readdirSync(profileFolder)) {
		const profile = JSON.parse(
			readFileSync(path.join(profileFolder, file), "utf8"),
		) as CpuProfile;
		const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
		profile.samples.forEach((id, index) => {
			const frame = nodes.get(id)?.callFrame;
			if (frame === undefined || frame.functionName === "(idle)") {
				return;
			}
			const part = partOf(frame.url, frame.functionName);
			const seconds = profile.timeDeltas[index] / 1e6;
			parts.set(part, (parts.get(part) ?? 0) + seconds);
			const name = `${frame.functionName || "(anonymous)"} (${frame.url.replace(/.*\/(dist|node_modules)\//, "")}:${frame.lineNumber})`;
			functions.set(name, (functions.get(name) ?? 0) + seconds);
		});
	}
	return {
		parts: Object.fromEntries(
			[...parts]
				.sort(([, a], [, b]) => b - a)
				.map(([part, seconds]) => [part, round2(seconds)]),
		),
		functions: [...functions]
			.sort(([, a], [, b]) => b - a)
			.slice(0, TOP_FUNCTIONS)
			.map(([name, seconds]) => `${round2(seconds)} s  ${name}`),
	};
}

function partOf(url: string, functionName: string): string {
	if (functionName === "(garbage collector)") {
		return "garbage collection";
	}
	if (functionName === "(program)" || functionName === "(root)") {
		return "V8 and native";
	}
	for (const [prefix, part] of PARTS) {
		if (url.includes(prefix)) {
			return part;
		}
	}
	return url === "" ? "native and built-ins" : "other";
}

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Output
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

function print(summary: RunSummary): void {
	console.log(
		`== ${summary.label}: ${summary.taxis} taxis, ${summary.riders} riders, ${summary.seconds} s after ${summary.setupSeconds} s of setup`,
	);
	console.log("rides", summary.rides);
	console.log("steps, ms since the request [count, median, p90]");
	for (const [name, value] of Object.entries(summary.steps)) {
		console.log(`  ${name.padEnd(18)} ${value.join("  ")}`);
	}
	console.log("rider [count, median, p90]", summary.rider);
	console.log("processes", summary.processes);
	console.log(
		`calls ${summary.calls} (${summary.callsPerMinute} a minute) [calls, failed, mean ms]`,
	);
	for (const [method, value] of Object.entries(summary.methods)) {
		console.log(`  ${method.padEnd(52)} ${value.join("  ")}`);
	}
	for (const [role, parts] of Object.entries(summary.profile ?? {})) {
		console.log(`CPU seconds of ${role} by part`);
		for (const [part, seconds] of Object.entries(parts)) {
			console.log(`  ${part.padEnd(32)} ${seconds}`);
		}
		for (const line of summary.topFunctions?.[role] ?? []) {
			console.log(`    ${line}`);
		}
	}
}

const args = process.argv.slice(2);
const folders = args.filter((arg) => !arg.startsWith("--"));
if (folders.length === 0) {
	console.error(
		"usage: node dist/scripts/load/load_summary.js [--profile] [--json] <run folder>...",
	);
	process.exit(1);
}
const summaries = folders.map((folder) =>
	summarize(folder, args.includes("--profile")),
);
if (args.includes("--json")) {
	console.log(JSON.stringify(summaries, null, "\t"));
} else {
	summaries.forEach(print);
}
