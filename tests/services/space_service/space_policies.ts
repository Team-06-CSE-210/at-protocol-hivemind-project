import type { AtprotoSpacePolicies } from "../../../services/space_service/atproto_spaces.js";
import { loadPolicy } from "../../gateway/gateway_contract.js";

// Every policy AtprotoSpaces needs, for one coordinator
export async function loadSpacePolicies(
	coordinatorDid: string,
): Promise<AtprotoSpacePolicies> {
	return {
		task: await loadPolicy("task.json", coordinatorDid),
		requestIntake: await loadPolicy("request_intake.json", coordinatorDid),
		offerIntake: await loadPolicy("offer_intake.json", coordinatorDid),
		feed: await loadPolicy("feed.json", coordinatorDid),
	};
}
