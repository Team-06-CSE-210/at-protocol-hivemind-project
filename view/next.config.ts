import path from "node:path";
import type { NextConfig } from "next";

// Next.js settings of the demo page.
// agentRules: next dev would otherwise write AGENTS.md with instructions for AI coding agents into
// view/ whenever it detects one; the repository keeps such files out.
// turbopack.root: the repository root, because the view imports the event format from
// demo/autonomous_taxi/demo_events.ts, outside view/. Set here, Next.js no longer guesses it from
// the two lockfiles (the repository's and the view's).
// rewrites: the page reaches the demo runner through its own origin, at /runner (view_config.ts).
// A browser on another machine then needs only the page's address, and a browser that blocks
// requests to another local port still gets the events. DEMO_RUNNER_URL: where the runner
// listens (demo/autonomous_taxi/config/demo_config.ts, eventsPort).

const RUNNER_URL = process.env.DEMO_RUNNER_URL ?? "http://localhost:8787";

const nextConfig: NextConfig = {
	agentRules: false,
	turbopack: {
		root: path.join(__dirname, ".."),
	},
	rewrites: async () => [
		{ source: "/runner/:path*", destination: `${RUNNER_URL}/:path*` },
	],
};

export default nextConfig;
