import type { DemoCommand } from "../../demo/autonomous_taxi/demo_events";
import { DEFAULT_VIEW_CONFIG } from "../view_config";

// Post a command to the demo runner (demo/autonomous_taxi/demo_commands.ts). Resolves with the
// runner's reason when it refuses, undefined when it carried the command out.
// Used by: components/demo_view.tsx and the tabs

export async function postCommand(
	command: DemoCommand,
): Promise<string | undefined> {
	try {
		const response = await fetch(DEFAULT_VIEW_CONFIG.commandUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(command),
			// The session's cookie, also to a runner on another origin (session.ts)
			credentials: "include",
		});
		if (response.ok) {
			return undefined;
		}
		return (await response.text()) || `The runner answered ${response.status}`;
	} catch {
		return "The demo runner cannot be reached";
	}
}
