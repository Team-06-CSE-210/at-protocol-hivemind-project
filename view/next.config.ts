import path from "node:path";
import type { NextConfig } from "next";

// Next.js settings of the demo map.
// agentRules: next dev would otherwise write AGENTS.md with instructions for AI coding agents into
// view/ whenever it detects one; the repository keeps such files out.
// turbopack.root: the repository root, because the view imports the event format from
// demo/autonomous_taxi/demo_events.ts, outside view/. Set here, Next.js no longer guesses it from
// the two lockfiles (the repository's and the view's).

const nextConfig: NextConfig = {
	agentRules: false,
	turbopack: {
		root: path.join(__dirname, ".."),
	},
};

export default nextConfig;
