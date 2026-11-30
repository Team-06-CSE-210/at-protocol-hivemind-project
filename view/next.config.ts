import type { NextConfig } from "next";

// Next.js settings of the demo map.
// agentRules: next dev would otherwise write AGENTS.md with instructions for AI coding agents into
// view/ whenever it detects one; the repository keeps such files out.

const nextConfig: NextConfig = {
	agentRules: false,
};

export default nextConfig;
