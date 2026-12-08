import { useEffect, useRef, useState } from "react";
import type {
	BillingPlan,
	DemoCommand,
	Operator,
	Taxi,
	TaxiStatus,
} from "../../demo/autonomous_taxi/demo_events";
import { type DemoState, moneyOf, sharedLock } from "../library/demo_state";
import { coordinatesOf } from "../library/geo_points";
import { NSID_PREFIX } from "../library/message_types";
import { type DistanceUnit, perUnitOf } from "../library/units";

// The Operators & billing tab: riders use the network for free; each operator pays Hivemind a
// share of the fare of every ride one of its taxis completes, and nothing else. Per operator:
// its status at the coordinator, the rides its taxis completed in this run with their fares and
// Hivemind's share, and, folded away until asked for, its taxis. A click on a taxi (here or on the map) flies the map to
// it and shows what is known about it: its account, vehicle, fares, what it is doing, the zone it
// belongs to (its colour on the map), the feeds it follows, and the agent profile it published.
// An operator's swatches are its taxis' colours: its shade of each zone they belong to. An
// operator the coordinator suspended (its taxis read no feed) can be made active again here.
// Used by: components/demo_view.tsx

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const STATUS: Record<TaxiStatus, { label: string; tag: string }> = {
	idle: { label: "Free", tag: "is-ok" },
	offered: { label: "Offer out", tag: "is-busy" },
	assigned: { label: "Assigned", tag: "is-busy" },
	enRoute: { label: "To pickup", tag: "is-busy" },
	arrived: { label: "At pickup", tag: "is-busy" },
	inProgress: { label: "With rider", tag: "is-busy" },
};

const PROFILE = `${NSID_PREFIX}agent.profile`;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tab
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

interface OperatorsTabProps {
	state: DemoState;
	// Kilometers or miles in the fares
	unit: DistanceUnit;
	// The taxi whose details are shown, picked here or on the map
	selectedTaxi?: string;
	onSelectTaxi(did: string | undefined): void;
	send(command: DemoCommand): Promise<void>;
}

export default function OperatorsTab({
	state,
	unit,
	selectedTaxi,
	onSelectTaxi,
	send,
}: OperatorsTabProps) {
	const { billingPlan: plan, operators } = state;
	// The operators whose list of taxis is unfolded
	const [open, setOpen] = useState<Set<string>>(new Set());
	const selectedOperator = state.taxis.find(
		({ did }) => did === selectedTaxi,
	)?.operatorDid;
	// A taxi picked on the map unfolds its operator's list
	useEffect(() => {
		if (selectedOperator !== undefined) {
			setOpen((current) => new Set(current).add(selectedOperator));
		}
	}, [selectedOperator]);

	if (plan === undefined) {
		return null;
	}
	const feesSoFar = operators.reduce(
		(sum, { invoice }) => sum + invoice.feeMinor,
		0,
	);
	const ridesSoFar = operators.reduce(
		(sum, { invoice }) => sum + invoice.completedRides,
		0,
	);
	return (
		<>
			<p className="panel-intro">
				Riders use Hivemind for free. Operators pay {plan.rideFeePercent}% of
				the fare of every ride their taxis complete, and nothing else.
			</p>
			<section className="panel-section">
				<header className="panel-section__header">
					<h2>Operators</h2>
					<p className="panel-section__note">
						So far: {moneyOf(feesSoFar, plan.currency)} to Hivemind from{" "}
						{ridesSoFar} completed ride{ridesSoFar === 1 ? "" : "s"}.
					</p>
				</header>
				<ul>
					{operators.map((operator) => (
						<OperatorRow
							key={operator.did}
							state={state}
							operator={operator}
							plan={plan}
							unit={unit}
							open={open.has(operator.did)}
							onToggle={(isOpen) =>
								setOpen((current) => {
									const next = new Set(current);
									if (isOpen) {
										next.add(operator.did);
									} else {
										next.delete(operator.did);
									}
									return next;
								})
							}
							selectedTaxi={selectedTaxi}
							onSelectTaxi={onSelectTaxi}
							send={send}
						/>
					))}
				</ul>
			</section>
		</>
	);
}

function OperatorRow({
	state,
	operator,
	plan,
	unit,
	open,
	onToggle,
	selectedTaxi,
	onSelectTaxi,
	send,
}: {
	state: DemoState;
	operator: Operator;
	plan: BillingPlan;
	unit: DistanceUnit;
	open: boolean;
	onToggle(open: boolean): void;
	selectedTaxi?: string;
	onSelectTaxi(did: string | undefined): void;
	send(command: DemoCommand): Promise<void>;
}) {
	const feeds = state.zones
		.filter(({ operatorDids }) => operatorDids.includes(operator.did))
		.map(({ displayName }) => displayName);
	const taxis = state.taxis.filter(
		({ operatorDid }) => operatorDid === operator.did,
	);
	// Its taxis' colours on the map: its shade of each zone they belong to
	const shades = new Map<string, string>();
	for (const { zone, color } of taxis) {
		if (!shades.has(color)) {
			shades.set(color, zoneNameOf(state, zone));
		}
	}
	const { invoice } = operator;
	const active = operator.status === "active";
	return (
		<li className={`operator-row${active ? "" : " is-suspended"}`}>
			<div className="operator-row__title">
				<span className="operator-swatches">
					{[...shades].map(([color, zoneName]) => (
						<span
							key={color}
							className="operator-swatch"
							style={{ background: color }}
							title={`Its taxis in ${zoneName}`}
						/>
					))}
				</span>
				<span className="operator-row__name">{operator.displayName}</span>
				<span className={`status-tag ${active ? "is-ok" : "is-bad"}`}>
					{active ? "Active" : "Suspended"}
				</span>
			</div>
			<p className="operator-row__facts">
				{taxis.length} taxi{taxis.length === 1 ? "" : "s"}, subscribed to{" "}
				{feeds.length === 0 ? "no feed" : feeds.join(", ")}.
			</p>
			<dl className="figures figures--compact">
				<div>
					<dt>Rides done</dt>
					<dd>{invoice.completedRides}</dd>
				</div>
				<div>
					<dt>Fares</dt>
					<dd>{moneyOf(invoice.faresMinor, plan.currency)}</dd>
				</div>
				<div>
					<dt>{plan.rideFeePercent}% fee</dt>
					<dd>{moneyOf(invoice.feeMinor, plan.currency)}</dd>
				</div>
			</dl>
			{!active && (
				<p className="operator-row__warning">
					Suspended. Its taxis read no feed and get no calls for offers until it
					is active again.
				</p>
			)}
			<details
				className="taxi-list"
				open={open}
				onToggle={(event) => onToggle(event.currentTarget.open)}
			>
				<summary className="taxi-list__summary">
					{taxis.length} taxi{taxis.length === 1 ? "" : "s"}
				</summary>
				<ul>
					{taxis.map((taxi) => (
						<TaxiRow
							key={taxi.did}
							state={state}
							taxi={taxi}
							unit={unit}
							feeds={feeds}
							suspended={!active}
							selected={taxi.did === selectedTaxi}
							onSelect={() =>
								onSelectTaxi(taxi.did === selectedTaxi ? undefined : taxi.did)
							}
						/>
					))}
				</ul>
			</details>
			{!active && (
				<button
					type="button"
					className="secondary-button"
					// Not while several people use the demo
					disabled={sharedLock(state) !== undefined}
					title={sharedLock(state)}
					onClick={() =>
						send({
							type: "setOperatorSuspended",
							operatorDid: operator.did,
							suspended: false,
						})
					}
				>
					Reactivate operator
				</button>
			)}
		</li>
	);
}

// One taxi; selected, also what is known about it
function TaxiRow({
	state,
	taxi,
	unit,
	feeds,
	suspended,
	selected,
	onSelect,
}: {
	state: DemoState;
	taxi: Taxi;
	unit: DistanceUnit;
	feeds: string[];
	suspended: boolean;
	selected: boolean;
	onSelect(): void;
}) {
	const row = useRef<HTMLLIElement>(null);
	// A taxi picked on the map comes into view in the list
	useEffect(() => {
		if (selected) {
			row.current?.scrollIntoView({ block: "start", behavior: "smooth" });
		}
	}, [selected]);
	const status = suspended
		? { label: "No access", tag: "is-bad" }
		: STATUS[taxi.status];
	return (
		<li ref={row} className={`taxi-row${selected ? " is-selected" : ""}`}>
			<button
				type="button"
				className="link-button taxi-row__name"
				aria-expanded={selected}
				title="Show on the map, with its details"
				onClick={onSelect}
			>
				{taxi.displayName}
			</button>
			<span className={`status-tag ${status.tag}`}>{status.label}</span>
			<span className="taxi-row__meta">
				{taxi.model}, {taxi.seats} seats. {fareOf(taxi, unit)}
			</span>
			{selected && <TaxiDetails state={state} taxi={taxi} feeds={feeds} />}
		</li>
	);
}

// What the demo knows about a taxi: its account, where it is, and the profile it published
function TaxiDetails({
	state,
	taxi,
	feeds,
}: {
	state: DemoState;
	taxi: Taxi;
	feeds: string[];
}) {
	// The agent profile as the taxi published it, from the protocol steps of this run
	const profile = state.steps.find(
		({ record }) =>
			record?.collection === PROFILE &&
			record.author === taxi.did &&
			record.value !== undefined,
	)?.record?.value;
	return (
		<div className="taxi-details">
			<dl className="taxi-details__facts">
				<dt>Account</dt>
				<dd>
					<code>{taxi.did}</code>
				</dd>
				<dt>Plate</dt>
				<dd>{taxi.plate}</dd>
				<dt>Position</dt>
				<dd>{coordinatesOf(taxi.position)}</dd>
				<dt>Zone</dt>
				<dd>
					<span
						className="operator-swatch operator-swatch--inline"
						style={{ background: taxi.color }}
						aria-hidden="true"
					/>
					{zoneNameOf(state, taxi.zone)}
				</dd>
				<dt>Follows</dt>
				<dd>
					{taxi.zone === undefined
						? feeds.length === 0
							? "no feed"
							: feeds.join(", ")
						: zoneNameOf(state, taxi.zone)}
				</dd>
			</dl>
			{profile === undefined ? (
				<p className="empty-note">
					Its agent profile is not among the steps the page kept.
				</p>
			) : (
				<>
					<p className="taxi-details__label">
						Public record <code>agent.profile</code> in its repo
					</p>
					<pre className="json json--plain">
						{JSON.stringify(profile, null, 2)}
					</pre>
				</>
			)}
		</div>
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The name of the zone a taxi belongs to (its colour on the map)
function zoneNameOf(state: DemoState, zone: string | undefined): string {
	return zone === undefined
		? "none"
		: (state.zones.find(({ uri }) => uri === zone)?.displayName ?? zone);
}

function fareOf({ pricing }: Taxi, unit: DistanceUnit): string {
	const free =
		pricing.baseFareMinor === 0 &&
		pricing.perKilometerMinor === 0 &&
		pricing.perMinuteMinor === 0;
	return free
		? "Rides free of charge."
		: `Fare ${moneyOf(pricing.baseFareMinor, pricing.currency)} + ${moneyOf(perUnitOf(pricing.perKilometerMinor, unit), pricing.currency)}/${unit} + ${moneyOf(pricing.perMinuteMinor, pricing.currency)}/min.`;
}
