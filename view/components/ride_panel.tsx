import { useEffect, useRef, useState } from "react";
import type {
	CoordinatorTask,
	DemoCommand,
	GeoPoint,
	Ride,
	RideOption,
	RiderPlaces,
	RiderWaiting,
	TaskOffer,
	TaskPhase,
} from "../../demo/autonomous_taxi/demo_events";
import {
	type DemoState,
	moneyOf,
	rideUnderWay,
	taxiNameOf,
} from "../library/demo_state";
import { coordinatesOf, metersBetween } from "../library/geo_points";
import type { ViewConfig } from "../view_config";

// The Ride tab, split by who can see what:
//  - Rider app: only what the requester's task handle reads from the task space. The request
//    form while no ride runs, the ride while one does. A click on the pickup or the destination
//    shows it on the map. When no taxi took a request, the rider is asked to wait for one or to
//    cancel; when no zone covers the pickup, to confirm that it lies outside the service zones.
//  - Inside the coordinator: the zones the request went to and every answer, which neither the
//    rider nor competing operators see. It stays on view after the ride, tagged "Last request".
// Used by: components/demo_view.tsx

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

type RideStep =
	| "collecting"
	| "awaitingSelection"
	| "assigned"
	| "onBoard"
	| "completed";

// The steps a ride goes through; choose mode adds the selection
const RIDE_STEPS: { step: RideStep; label: string; chooseOnly?: boolean }[] = [
	{ step: "collecting", label: "Collecting offers" },
	{ step: "awaitingSelection", label: "Choose a taxi", chooseOnly: true },
	{ step: "assigned", label: "Taxi on the way" },
	{ step: "onBoard", label: "On board" },
	{ step: "completed", label: "Arrived" },
];

// agent.progress statuses the taxi reports (TaxiBehavior), in words
const PROGRESS_LABEL: Record<string, string> = {
	accepted: "assignment accepted, heading to the pickup",
	enRoute: "on the way to the pickup",
	arrived: "waiting at the pickup",
	inProgress: "driving to the destination",
	completed: "arrived",
	failed: "the ride could not be completed",
};

// How the last ride ended (task_lifecycle.md, End phases); noOffers and noCoverage are asked
// about first (NoTaxiPrompt, NotInZonePrompt)
const OUTCOME: Partial<Record<TaskPhase, string>> = {
	completed: "The last ride is complete.",
	noCoverage: "The last pickup was not in a service zone.",
	noOffers: "No taxi was available for the last request.",
	expired: "The last request expired before a taxi was chosen.",
	cancelled: "The last request was cancelled.",
	failed: "The last ride failed.",
};

// What the coordinator's phase means, and its mark: open (magenta), ok (green), warn (orange)
const PHASE: Record<TaskPhase, { label: string; mark: string }> = {
	collecting: { label: "Collecting offers", mark: "is-open" },
	awaitingSelection: {
		label: "Waiting for the rider to choose",
		mark: "is-open",
	},
	assigned: { label: "Assigned", mark: "is-ok" },
	completed: { label: "Completed", mark: "is-ok" },
	cancelled: { label: "Cancelled by the rider", mark: "" },
	failed: { label: "Failed", mark: "is-warn" },
	noCoverage: { label: "No matching feed", mark: "is-warn" },
	noOffers: { label: "No offers", mark: "is-warn" },
	expired: { label: "Expired", mark: "is-warn" },
};

const SECONDS_PER_MINUTE = 60;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tab
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

interface RideTabProps {
	state: DemoState;
	task?: CoordinatorTask;
	config: ViewConfig;
	focusedZone?: string;
	onFocusZone(uri: string): void;
	// A click on the pickup or the destination: show it on the map
	onShowPlace(point: GeoPoint): void;
	send(command: DemoCommand): Promise<void>;
}

export default function RideTab({
	state,
	task,
	config,
	focusedZone,
	onFocusZone,
	onShowPlace,
	send,
}: RideTabProps) {
	const { ride } = state;
	const nameOf = (did: string) => taxiNameOf(state, did);

	return (
		<>
			<section className="panel-section" aria-labelledby="rider-heading">
				<header className="panel-section__header">
					<h2 id="rider-heading">
						Rider app <span className="scope-tag">Rider's view</span>
					</h2>
					<p className="panel-section__note">
						Shows only what the rider can read from their task space.
					</p>
				</header>
				{ride !== undefined && rideUnderWay(ride) ? (
					<ActiveRide
						ride={ride}
						places={state.riderPlaces}
						shownOptions={config.shownOptions}
						timeScale={state.timeScale}
						waiting={state.waiting}
						nameOf={nameOf}
						onShowPlace={onShowPlace}
						send={send}
					/>
				) : state.waiting !== undefined ? (
					<WaitingForTaxi
						waiting={state.waiting}
						places={state.riderPlaces}
						onShowPlace={onShowPlace}
						send={send}
					/>
				) : (
					<RequestForm
						state={state}
						config={config}
						onShowPlace={onShowPlace}
						send={send}
					/>
				)}
			</section>

			<section
				className="panel-section panel-section--private"
				aria-labelledby="coordinator-heading"
			>
				<header className="panel-section__header">
					<h2 id="coordinator-heading">
						Inside the coordinator{" "}
						<span className="scope-tag scope-tag--private">
							Coordinator only
						</span>
						{/* The task stays on view after its ride: say that it is over */}
						{task !== undefined &&
							ride !== undefined &&
							!rideUnderWay(ride) && (
								<span className="scope-tag scope-tag--past">Last request</span>
							)}
					</h2>
					<p className="panel-section__note">
						Private to the coordinator. Neither the rider nor competing
						operators see these offers.
					</p>
				</header>
				{task === undefined ? (
					<p className="empty-note">
						Request a ride to see which feeds it is routed to and which taxis
						answer.
					</p>
				) : (
					<CoordinatorView
						state={state}
						task={task}
						assignedAgent={task.assignedAgent ?? ride?.assignedAgent}
						focusedZone={focusedZone}
						onFocusZone={onFocusZone}
						nameOf={nameOf}
					/>
				)}
			</section>
		</>
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Rider app
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// No ride under way: how the last one ended, and the next request
function RequestForm({
	state,
	config,
	onShowPlace,
	send,
}: Pick<RideTabProps, "state" | "config" | "onShowPlace" | "send">) {
	const { ride, refusal, riderPlaces } = state;
	const [passengers, setPassengers] = useState(2);
	// What the runner takes; before its first snapshot, only the number shown
	const { min: fewest, max: most } = state.limits?.passengers ?? {
		min: passengers,
		max: passengers,
	};
	const [chooseFromBest, setChooseFromBest] = useState(true);
	const [sending, setSending] = useState(false);
	// The ride whose prompt the rider answered; the prompt stays until then
	const [answered, setAnswered] = useState<string>();
	const outcome = ride?.phase === undefined ? undefined : OUTCOME[ride.phase];
	const wait = riderPlaces?.waitSeconds;

	const submit = async () => {
		setSending(true);
		await send({ type: "requestRide", passengers, chooseFromBest });
		setSending(false);
	};

	// The last request found no taxi, or no zone: ask before showing the form again
	if (
		refusal === undefined &&
		ride !== undefined &&
		answered !== ride.taskId &&
		(ride.phase === "noOffers" || ride.phase === "noCoverage")
	) {
		const answer = () => setAnswered(ride.taskId);
		return ride.phase === "noOffers" ? (
			<NoTaxiPrompt
				search={ride.search}
				onWait={async () => {
					answer();
					await send({ type: "waitForTaxi" });
				}}
				onCancel={answer}
			/>
		) : (
			<NotInZonePrompt onConfirm={answer} />
		);
	}

	return (
		<div className="ride-form">
			{refusal !== undefined && (
				<p className="outcome outcome--attention" role="alert">
					{refusal}
				</p>
			)}
			{refusal === undefined && outcome !== undefined && (
				<p
					className={`outcome outcome--${ride?.phase === "completed" ? "ok" : ride?.phase === "cancelled" ? "neutral" : "attention"}`}
				>
					{outcome}
					{ride?.phase === "completed" && ride.assignedAgent !== undefined
						? ` Driven by ${taxiNameOf(state, ride.assignedAgent)}.`
						: ""}
				</p>
			)}
			{riderPlaces !== undefined && (
				<Places places={riderPlaces} onShow={onShowPlace} />
			)}
			{/* Before any taxi has offered: the drive between the places and the nearest free taxi's
			    way to the pickup, both along the roads, from the runner's one look at them */}
			{riderPlaces?.tripSeconds !== undefined &&
				riderPlaces.tripMeters !== undefined && (
					<p className="trip-estimate">
						{wait === undefined ? (
							<>
								No free taxi is near enough right now. The drive itself takes{" "}
								<strong>about {minutesOf(riderPlaces.tripSeconds)}</strong>
							</>
						) : (
							<>
								<strong>
									About {minutesOf(wait + riderPlaces.tripSeconds)}
								</strong>{" "}
								to the destination with the nearest free taxi: {minutesOf(wait)}{" "}
								until it is at the pickup, {minutesOf(riderPlaces.tripSeconds)}{" "}
								for the drive
							</>
						)}{" "}
						({(riderPlaces.tripMeters / 1000).toFixed(1)} km). By road, as of
						when the places were set; each taxi's own times come with its offer.
					</p>
				)}
			<p className="ride-form__hint">
				On the map: drag the rider to move the pickup, drag the cross-hair to
				move the destination. Click a place above to see it on the map.
			</p>

			<div className="field-row">
				<span id="passengers-label">Passengers</span>
				<div className="stepper">
					<button
						type="button"
						aria-label="Fewer passengers"
						onClick={() =>
							setPassengers((count) => Math.max(fewest, count - 1))
						}
					>
						−
					</button>
					<output aria-labelledby="passengers-label">{passengers}</output>
					<button
						type="button"
						aria-label="More passengers"
						onClick={() => setPassengers((count) => Math.min(most, count + 1))}
					>
						+
					</button>
				</div>
			</div>

			{/* Taxi selection: a switch between the two selection modes of a request */}
			<div className="mode-switch">
				<span id="mode-label" className="mode-switch__label">
					Taxi selection
				</span>
				<div
					className={`mode-switch__track${chooseFromBest ? " is-second" : ""}`}
					role="radiogroup"
					aria-labelledby="mode-label"
				>
					{/* biome-ignore lint/a11y/useSemanticElements: two buttons over a sliding thumb, which radio inputs cannot be styled as */}
					<button
						type="button"
						role="radio"
						aria-checked={!chooseFromBest}
						onClick={() => setChooseFromBest(false)}
					>
						Auto recommend
					</button>
					{/* biome-ignore lint/a11y/useSemanticElements: as above */}
					<button
						type="button"
						role="radio"
						aria-checked={chooseFromBest}
						onClick={() => setChooseFromBest(true)}
					>
						Choose myself
					</button>
				</div>
				<p className="mode-switch__note">
					{chooseFromBest
						? `Choose myself: the coordinator ranks the offers, the rider picks one of the best ${config.shownOptions}.`
						: "Auto recommend: the coordinator assigns the best offer itself."}
				</p>
			</div>

			<button
				type="button"
				className="primary-button"
				onClick={submit}
				disabled={sending}
			>
				{sending ? "Sending request…" : "Request ride"}
			</button>
		</div>
	);
}

// No taxi took the request (noOffers), even after the coordinator widened its search (ADR-017):
// the rider keeps the request, and the app requests the ride again, as widely, until a taxi takes
// it, or cancels. The request has ended either way; cancelling only leaves it at that
function NoTaxiPrompt({
	search,
	onWait,
	onCancel,
}: {
	search?: Ride["search"];
	onWait(): Promise<void>;
	onCancel(): void;
}) {
	return (
		<div
			className="prompt"
			role="alertdialog"
			aria-labelledby="no-taxi-title"
			aria-describedby="no-taxi-text"
		>
			<p id="no-taxi-title" className="prompt__title">
				No taxi available
			</p>
			<p id="no-taxi-text">
				{search === undefined || search.candidates === 0
					? "No free taxi could take this ride right now."
					: `The coordinator asked the ${search.candidates} free taxi${search.candidates === 1 ? "" : "s"} nearest the pickup, in ${search.batches} widening searches, and none could take this ride right now.`}{" "}
				Keep the request, and the rider's app keeps searching as widely until a
				taxi takes it, or cancel the request.
			</p>
			<div className="prompt__actions">
				<button
					type="button"
					className="primary-button primary-button--small"
					onClick={onWait}
				>
					Keep searching
				</button>
				<button type="button" className="secondary-button" onClick={onCancel}>
					Cancel request
				</button>
			</div>
		</div>
	);
}

// What the coordinator's search is doing while it collects (taskState#search, ADR-017): the taxis
// it asks first, then each wider batch while none takes the ride
function searchText(search: Ride["search"]): string {
	if (search === undefined) {
		return "Taxis are answering.";
	}
	const { batch, batches, candidates } = search;
	const taxis = `${candidates} free taxi${candidates === 1 ? "" : "s"}`;
	if (batch === 1) {
		return `It asks the ${taxis} nearest the pickup.`;
	}
	return batch < batches
		? `No taxi took it yet: expanding the search to the ${taxis} nearest the pickup (search ${batch} of ${batches}).`
		: `Searching as widely as it can: the ${taxis} nearest the pickup.`;
}

// No zone the rider may use covers the pickup (noCoverage): no taxi was asked. The rider
// confirms that the pickup lies outside the service zones
function NotInZonePrompt({ onConfirm }: { onConfirm(): void }) {
	return (
		<div
			className="prompt"
			role="alertdialog"
			aria-labelledby="no-zone-title"
			aria-describedby="no-zone-text"
		>
			<p id="no-zone-title" className="prompt__title">
				Not in a service zone
			</p>
			<p id="no-zone-text">
				No zone this rider may use covers the pickup, so no taxi was asked. Move
				the pickup into a zone, or let the rider use the private campus zone in
				the Feeds tab.
			</p>
			<div className="prompt__actions">
				<button
					type="button"
					className="primary-button primary-button--small"
					onClick={onConfirm}
				>
					OK
				</button>
			</div>
		</div>
	);
}

// The rider waits for a free taxi between two requests: how many were made, when the next
// goes out, and a way to stop
function WaitingForTaxi({
	waiting,
	places,
	onShowPlace,
	send,
}: {
	waiting: RiderWaiting;
	places?: RiderPlaces;
	onShowPlace(point: GeoPoint): void;
	send(command: DemoCommand): Promise<void>;
}) {
	useSecondTicker();
	const { tries, nextTryAt } = waiting;
	return (
		<div className="waiting">
			<p className="waiting__title">Waiting for a free taxi</p>
			<p>
				{tries === 0
					? "No taxi took the request."
					: `No taxi took the ${tries + 1} requests so far.`}{" "}
				{nextTryAt === undefined
					? "Requesting again…"
					: `The app requests the ride again in ${secondsUntil(nextTryAt)} s.`}
			</p>
			{places !== undefined && <Places places={places} onShow={onShowPlace} />}
			<button
				type="button"
				className="secondary-button"
				onClick={() => send({ type: "stopWaiting" })}
			>
				Stop waiting
			</button>
		</div>
	);
}

// Where the ride starts and ends: the address near each, for the viewer to recognise the place,
// and the coordinates, which are what the request carries
function Places({
	places,
	onShow,
}: {
	places: RiderPlaces;
	onShow(point: GeoPoint): void;
}) {
	return (
		<dl className="places">
			<Place
				kind="pickup"
				label="Pickup"
				point={places.pickup}
				address={places.pickupAddress}
				roadside={places.pickupRoadside}
				onShow={onShow}
			/>
			<Place
				kind="dropoff"
				label="Destination"
				point={places.dropoff}
				address={places.dropoffAddress}
				roadside={places.dropoffRoadside}
				onShow={onShow}
			/>
		</dl>
	);
}

// One place, on a line of its own: the street on the first line (cut short with an ellipsis, the
// whole address in its tooltip; a click shows the place on the map), the area and the
// coordinates below; and, for a place off the road, how far away at the roadside the taxi stops
function Place({
	kind,
	label,
	point,
	address,
	roadside,
	onShow,
}: {
	kind: "pickup" | "dropoff";
	label: string;
	point: GeoPoint;
	address?: string;
	roadside?: GeoPoint;
	onShow(point: GeoPoint): void;
}) {
	// "3852 First Avenue, San Diego": the street, then the area
	const [street, ...area] = (address ?? "Looking up the address…").split(", ");
	return (
		<div className={`place place--${kind}`}>
			<dt>{label}</dt>
			<dd>
				<button
					type="button"
					className="place__street"
					title={`Show on the map${address === undefined ? "" : `: ${address}`}`}
					onClick={() => onShow(point)}
				>
					{street}
				</button>
				<span className="place__where">
					{area.length > 0 && <span>{area.join(", ")}</span>}
					<code>{coordinatesOf(point)}</code>
				</span>
				{roadside !== undefined && (
					<span className="place__roadside">
						Off the road: the taxi stops at the roadside,{" "}
						{Math.round(metersBetween(point, roadside))} m away
					</span>
				)}
			</dd>
		</div>
	);
}

// A ride under way: its steps, the options in choose mode, the assigned taxi
function ActiveRide({
	ride,
	places,
	shownOptions,
	timeScale,
	waiting,
	nameOf,
	onShowPlace,
	send,
}: {
	ride: Ride;
	places?: RiderPlaces;
	shownOptions: number;
	// Simulated seconds per real second
	timeScale: number;
	// The rider waits for a free taxi and this is one of the requests made meanwhile
	waiting?: RiderWaiting;
	nameOf(did: string): string;
	onShowPlace(point: GeoPoint): void;
	send(command: DemoCommand): Promise<void>;
}) {
	useSecondTicker();
	const current = currentStep(ride);
	const steps = RIDE_STEPS.filter(
		({ chooseOnly }) => !chooseOnly || ride.selectionMode === "choose",
	);
	const currentIndex = steps.findIndex(({ step }) => step === current);
	const options = ride.options.slice(0, shownOptions);
	const { terms } = ride;
	const onBoard = current === "onBoard";
	const toNextStop = useSecondsToNextStop(ride.progressEta, timeScale);
	const ahead = timesAhead(ride, toNextStop);

	return (
		<div className="active-ride">
			<ol className="ride-steps" aria-label="Ride progress">
				{steps.map(({ step, label }, index) => (
					<li
						key={step}
						className={
							index < currentIndex
								? "is-done"
								: index === currentIndex
									? "is-current"
									: undefined
						}
						aria-current={index === currentIndex ? "step" : undefined}
					>
						{label}
					</li>
				))}
			</ol>

			{places !== undefined && <Places places={places} onShow={onShowPlace} />}

			{(ride.phase === undefined || ride.phase === "collecting") && (
				<p>
					The request for {ride.passengers} passenger
					{ride.passengers === 1 ? "" : "s"} is with the coordinator.{" "}
					{searchText(ride.search)}
					{waiting !== undefined &&
						` Waiting for a free taxi: request ${waiting.tries + 1}.`}
				</p>
			)}

			{ride.phase === "awaitingSelection" && (
				<div className="options">
					<p>
						{ride.options.length} taxi{ride.options.length === 1 ? "" : "s"}{" "}
						offered a ride
						{ride.options.length > options.length
							? `; these are the best ${options.length}`
							: ""}
						. Choose one within {secondsUntil(ride.selectBy)} s.
					</p>
					<ul className="options__list">
						{options.map((option, index) => (
							<li
								key={option.optionId}
								className={`option-row${index === 0 ? " is-best" : ""}`}
							>
								<div className="option-row__main">
									<span className="option-row__name">
										{nameOf(option.agent)}
									</span>
									<span className="option-row__meta">
										{index === 0 ? "Best match" : `Rank ${index + 1}`} · pickup
										in {minutesOf(option.pickupEtaSeconds)} · score{" "}
										{option.score}
									</span>
								</div>
								{/* What the rider decides by: when this taxi would have them there */}
								<span className="option-row__figure">
									{minutesOf(arrivalOf(option))}
									<small>to destination</small>
								</span>
								<span className="option-row__figure">
									{option.priceMinor === undefined ||
									option.currency === undefined
										? "–"
										: moneyOf(option.priceMinor, option.currency)}
									<small>fare</small>
								</span>
								<button
									type="button"
									className={
										index === 0
											? "primary-button primary-button--small"
											: "secondary-button"
									}
									onClick={() =>
										send({
											type: "selectOption",
											taskId: ride.taskId,
											optionId: option.optionId,
										})
									}
								>
									Choose
								</button>
							</li>
						))}
					</ul>
				</div>
			)}

			{ride.assignedAgent !== undefined && (
				<div className="assigned-ride">
					<p className="assigned-ride__vehicle">{nameOf(ride.assignedAgent)}</p>
					{terms !== undefined && (
						<dl className="figures figures--four">
							<div>
								<dt>Fare</dt>
								<dd>{moneyOf(terms.priceMinor, terms.currency)}</dd>
							</div>
							<div>
								<dt>Trip</dt>
								<dd>{(terms.tripDistanceMeters / 1000).toFixed(1)} km</dd>
							</div>
							<div>
								<dt>{onBoard ? "Trip time" : "Pickup in"}</dt>
								<dd>
									{onBoard
										? minutesOf(terms.tripDurationSeconds)
										: timeLeft(ahead?.toPickup)}
								</dd>
							</div>
							<div>
								<dt>At the destination in</dt>
								<dd>{timeLeft(ahead?.toDestination)}</dd>
							</div>
						</dl>
					)}
					<p className="assigned-ride__update">
						{terms === undefined
							? ""
							: `${terms.vehicleModel}${terms.plate === undefined ? "" : `, ${terms.plate}`}. `}
						{ride.progress === undefined
							? "Waiting for the taxi's first report."
							: `Latest from the taxi: ${PROGRESS_LABEL[ride.progress] ?? ride.progress}.`}
					</p>
				</div>
			)}

			{!onBoard && (
				<button
					type="button"
					className="text-button"
					onClick={() => send({ type: "cancelRide", taskId: ride.taskId })}
				>
					Cancel request
				</button>
			)}
		</div>
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Inside the coordinator
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// What only the coordinator sees of the task: its phase, the zones the request was routed to
// (a click points one out on the map), and every answer, accepts first and soonest first
function CoordinatorView({
	state,
	task,
	assignedAgent,
	focusedZone,
	onFocusZone,
	nameOf,
}: {
	state: DemoState;
	task: CoordinatorTask;
	assignedAgent?: string;
	focusedZone?: string;
	onFocusZone(uri: string): void;
	nameOf(did: string): string;
}) {
	const zones = state.zones.filter(({ uri }) =>
		task.dispatchedZones.includes(uri),
	);
	// The taxis that could answer: those of the operators on the zones it went to
	const operators = new Set(zones.flatMap(({ operatorDids }) => operatorDids));
	const eligible = state.taxis.filter(({ operatorDid }) =>
		operators.has(operatorDid),
	).length;
	const offers = [...task.offers].sort(byAnswer);
	const phase = task.phase === undefined ? undefined : PHASE[task.phase];

	return (
		<div className="coordinator-task">
			<p className="coordinator-task__phase">
				<span
					className={`phase-mark ${phase?.mark ?? "is-open"}`}
					aria-hidden="true"
				/>
				{phase?.label ?? "Request received"}
				<span className="coordinator-task__counts">
					{task.offers.length} of {eligible} taxis answered
				</span>
			</p>

			<h3 className="subheading">Routed to</h3>
			{zones.length === 0 ? (
				<p className="empty-note">No feed matched this request.</p>
			) : (
				<ul className="feed-chips">
					{zones.map((zone) => (
						<li key={zone.uri}>
							<button
								type="button"
								className={`feed-chip${zone.access === "private" ? " is-private" : ""}${zone.uri === focusedZone ? " is-focused" : ""}`}
								onClick={() => onFocusZone(zone.uri)}
							>
								{zone.displayName}
							</button>
						</li>
					))}
				</ul>
			)}

			{offers.length > 0 && (
				<>
					<h3 className="subheading">Answers</h3>
					<table className="offer-table">
						<thead>
							<tr>
								<th scope="col">Taxi</th>
								<th scope="col">Answer</th>
								<th scope="col" className="numeric">
									Fare
								</th>
							</tr>
						</thead>
						<tbody>
							{offers.map((offer) => (
								<tr
									key={offer.agent}
									className={
										offer.agent === assignedAgent
											? "is-winner"
											: offer.decision === "decline"
												? "is-muted"
												: undefined
									}
								>
									<td>
										{nameOf(offer.agent)}
										{offer.agent === assignedAgent && (
											<span className="winner-tag">assigned</span>
										)}
									</td>
									<td>
										{offer.decision === "accept"
											? `${minutesOf(offer.pickupEtaSeconds)} away`
											: `Declined: ${offer.declineReason ?? "no reason"}`}
									</td>
									<td className="numeric">
										{offer.priceMinor === undefined ||
										offer.currency === undefined
											? "–"
											: moneyOf(offer.priceMinor, offer.currency)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</>
			)}
			<p className="coordinator-task__ids">
				Task <code>{task.taskId}</code>
			</p>
		</div>
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Accepts before declines, the soonest pickup first
function byAnswer(a: TaskOffer, b: TaskOffer): number {
	if (a.decision !== b.decision) {
		return a.decision === "accept" ? -1 : 1;
	}
	return (a.pickupEtaSeconds ?? 0) - (b.pickupEtaSeconds ?? 0);
}

function minutesOf(seconds: number | undefined): string {
	return seconds === undefined
		? "–"
		: `${Math.round(seconds / SECONDS_PER_MINUTE)} min`;
}

// Simulated seconds until a taxi that made this offer has the rider at the destination: its way
// to the pickup and the trip, both from the offer
function arrivalOf({
	pickupEtaSeconds,
	tripDurationSeconds,
}: RideOption): number | undefined {
	return pickupEtaSeconds === undefined || tripDurationSeconds === undefined
		? undefined
		: pickupEtaSeconds + tripDurationSeconds;
}

// A time still to go, counted down: whole minutes, and "under 1 min" for the last one
function timeLeft(seconds: number | undefined): string {
	return seconds !== undefined && seconds < SECONDS_PER_MINUTE
		? "under 1 min"
		: minutesOf(seconds);
}

// Simulated seconds until the taxi is at the pickup (while it still drives there) and until the
// rider is at the destination, from what the taxi itself said, so nothing asks a route service
// again: the pickup time and the trip time of its offer (the assignment's terms), and, while it
// drives, the simulated seconds to its next stop (useSecondsToNextStop). Estimates: a clock that
// differs from the runner's shifts them
function timesAhead(
	ride: Ride,
	toNextStop: number | undefined,
): { toPickup?: number; toDestination: number } | undefined {
	const { terms, progress } = ride;
	if (terms === undefined) {
		return undefined;
	}
	switch (progress) {
		case "arrived":
			return { toDestination: terms.tripDurationSeconds };
		case "inProgress":
			return { toDestination: toNextStop ?? terms.tripDurationSeconds };
		case "completed":
			return { toDestination: 0 };
		default: {
			// On the way to the pickup, or about to set off
			const toPickup =
				progress === "enRoute" && toNextStop !== undefined
					? toNextStop
					: terms.pickupEtaSeconds;
			return {
				toPickup,
				toDestination: toPickup + terms.tripDurationSeconds,
			};
		}
	}
}

function secondsUntil(time: string | undefined): number {
	return time === undefined
		? 0
		: Math.max(0, Math.round((Date.parse(time) - Date.now()) / 1000));
}

// The step to highlight: the phase, refined by the taxi's progress once it is assigned
function currentStep({ phase, progress }: Ride): RideStep | undefined {
	if (phase === "completed" || progress === "completed") {
		return "completed";
	}
	if (phase === "assigned") {
		return progress === "arrived" || progress === "inProgress"
			? "onBoard"
			: "assigned";
	}
	if (phase === undefined || phase === "collecting") {
		return "collecting";
	}
	return phase === "awaitingSelection" ? "awaitingSelection" : undefined;
}

// Simulated seconds until the taxi's next stop. Its latest report gives a real arrival time,
// worked out at the time scale of that moment. When the time scale changes during the leg, the
// simulated time still to go is kept and counted down at the new scale from then on, so the
// countdown neither runs out early (slower) nor jumps far ahead (faster). The anchor is updated
// during render, the same way whatever renders twice. Only changes this page saw are counted:
// a page loaded after one falls back to the report's time until the taxi's next report
function useSecondsToNextStop(
	progressEta: string | undefined,
	timeScale: number,
): number | undefined {
	const anchor = useRef<{
		eta: string;
		secondsLeft: number;
		atMs: number;
		timeScale: number;
	}>(undefined);
	if (progressEta === undefined) {
		anchor.current = undefined;
		return undefined;
	}
	const nowMs = Date.now();
	let current = anchor.current;
	if (current === undefined || current.eta !== progressEta) {
		// A new report: count from its arrival time, at the current scale
		current = {
			eta: progressEta,
			secondsLeft:
				(Math.max(0, Date.parse(progressEta) - nowMs) / 1000) * timeScale,
			atMs: nowMs,
			timeScale,
		};
	} else if (current.timeScale !== timeScale) {
		// The scale changed: keep what was left, counted at the old scale until now
		current = {
			eta: progressEta,
			secondsLeft: Math.max(
				0,
				current.secondsLeft -
					((nowMs - current.atMs) / 1000) * current.timeScale,
			),
			atMs: nowMs,
			timeScale,
		};
	}
	anchor.current = current;
	const { secondsLeft, atMs } = current;
	return Math.max(0, secondsLeft - ((nowMs - atMs) / 1000) * timeScale);
}

// Render again every second, so the countdown to selectBy stays current
function useSecondTicker(): void {
	const [, setTick] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setTick((tick) => tick + 1), 1000);
		return () => clearInterval(timer);
	}, []);
}
