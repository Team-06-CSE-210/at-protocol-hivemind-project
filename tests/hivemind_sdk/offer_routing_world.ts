import { l } from "@atproto/lex";
import { createMemoryStores } from "../../core/coordinator/data/memory_stores.js";
import { ManualClock } from "../../core/coordinator/library/clock.js";
import { CoordinatorApiHandlers } from "../../core/coordinator/runtime/api_handlers.js";
import {
	LocalSimGateway,
	LocalSimSpaceAuthority,
} from "../../core/protocol/communication/in_memory/at_gateway_localsim.js";
import { AtProtocolNetwork } from "../../core/protocol/communication/in_memory/at_protocol_network.js";
import type { Dispatch } from "../../core/protocol/interfaces/internal/types.js";
import { coordinatorServiceId } from "../../core/protocol/protocol_config/coordinator_service.js";
import { offerIntakeSpaceRef } from "../../core/protocol/protocol_config/space_definition.js";
import { AtprotoSpaces } from "../../services/space_service/atproto_spaces.js";
import {
	COORDINATOR,
	DOWNTOWN_FEED,
	rideRequest,
	START,
	seedParticipants,
	TAXI_ONE,
	taskIdFor,
} from "../coordinator/fixtures.js";
import { loadSpacePolicies } from "../services/space_service/space_policies.js";

// Real local gateways and coordinator access checks, with the coordinator's spaces set up and
// written through AtprotoSpaces.
export async function createOfferRoutingWorld() {
	const network = new AtProtocolNetwork();
	const coordinator = new LocalSimGateway(network, COORDINATOR);
	const taxi = new LocalSimGateway(network, TAXI_ONE);
	const authority = new LocalSimSpaceAuthority(network, COORDINATOR);
	const stores = createMemoryStores(COORDINATOR);
	const clock = new ManualClock(START);
	await seedParticipants(stores);
	const api = new CoordinatorApiHandlers({
		coordinator: COORDINATOR,
		stores,
		gateway: coordinator,
		indexer: { apply: (change) => stores.publicIndex.apply(change) },
		clock,
	});
	network.registerService(coordinatorServiceId(COORDINATOR), {
		checkUserAccess: api.checkUserAccess.bind(api),
	});
	const spaces = new AtprotoSpaces(
		{ coordinator: COORDINATOR, gateway: coordinator, authority },
		await loadSpacePolicies(COORDINATOR),
	);
	await spaces.setUpIntakes();
	const intake = offerIntakeSpaceRef(COORDINATOR);
	const feed = await spaces.setUpFeedSpace(DOWNTOWN_FEED);
	const dispatch: Dispatch = {
		$type: "com.hivemind-network.coordinator.dispatch",
		taskId: taskIdFor("offerrouting"),
		payload: rideRequest(taskIdFor("offerrouting")).payload,
		respondBy: l.toDatetimeString(new Date(START.getTime() + 30_000)),
		createdAt: l.toDatetimeString(START),
	};
	const publish = (record: Dispatch = dispatch) =>
		spaces.writeDispatch(DOWNTOWN_FEED, record);
	return {
		network,
		coordinator,
		taxi,
		authority,
		stores,
		clock,
		spaces,
		intake,
		feed,
		dispatch,
		publish,
	};
}
