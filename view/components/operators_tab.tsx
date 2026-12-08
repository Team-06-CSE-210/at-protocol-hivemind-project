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

// The Operators & billing tab: riders use the network for free; each operator pays a flat monthly
// fee per enrolled taxi, plus a small fee per assignment above the included ones. Per operator:
// its status at the coordinator, this month's invoice with the assignments of this run, and,
// folded away until asked for, its taxis. A click on a taxi (here or on the map) flies the map to
// it and shows what is known about it: its account, vehicle, fares, what it is doing, the zone it
// belongs to (its colour on the map), the feeds it follows, and the agent profile it published.
// An operator's swatches are its taxis' colours: its shade of each zone they belong to. A failed payment can be simulated: the
// coordinator suspends the operator, and its taxis lose their access to every feed, without
// touching their data; a payment makes it active again.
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
	// The taxi whose details are shown, picked here or on the map
	selectedTaxi?: string;
	onSelectTaxi(did: string | undefined): void;
	send(command: DemoCommand): Promise<void>;
}

export default function OperatorsTab({
	state,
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
	const monthlyTotal = operators
		.filter(({ status }) => status === "active")
		.reduce(
			(sum, { invoice }) => sum + invoice.flatFeeMinor + invoice.usageFeeMinor,
			0,
		);
	return (
		<>
			<p className="panel-intro">
				Riders use Hivemind for free. Operators pay{" "}
				{moneyOf(plan.monthlyFeePerAgentMinor, plan.currency)} per taxi per
				month, which includes{" "}
				{plan.includedAssignmentsPerAgent.toLocaleString("en-US")} assignments.
				Each further assignment costs {perAssignmentOf(plan)}.
			</p>
			<section className="panel-section">
				<header className="panel-section__header">
					<h2>Operators</h2>
					<p className="panel-section__note">
						This month: {moneyOf(monthlyTotal, plan.currency)} from active
						operators.
					</p>
				</header>
				<ul>
					{operators.map((operator) => (
						<OperatorRow
							key={operator.did}
							state={state}
							operator={operator}
							plan={plan}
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
	open,
	onToggle,
	selectedTaxi,
	onSelectTaxi,
	send,
}: {
	state: DemoState;
	operator: Operator;
	plan: BillingPlan;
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
					<dt>Flat fee</dt>
					<dd>{moneyOf(invoice.flatFeeMinor, plan.currency)}</dd>
				</div>
				<div>
					<dt>Assignments</dt>
					<dd>{invoice.assignments}</dd>
				</div>
				<div>
					<dt>Usage fee</dt>
					<dd>{moneyOf(invoice.usageFeeMinor, plan.currency)}</dd>
				</div>
			</dl>
			{!active && (
				<p className="operator-row__warning">
					Payment failed. Its taxis read no feed and get no calls for offers
					until a payment succeeds.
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
			<button
				type="button"
				className={
					active ? "text-button text-button--warn" : "secondary-button"
				}
				// Not while several people use the demo
				disabled={sharedLock(state) !== undefined}
				title={sharedLock(state)}
				onClick={() =>
					send({
						type: "setOperatorSuspended",
						operatorDid: operator.did,
						suspended: active,
					})
				}
			>
				{active ? "Simulate failed payment" : "Reactivate operator"}
			</button>
		</li>
	);
}

// One taxi; selected, also what is known about it
function TaxiRow({
	state,
	taxi,
	feeds,
	suspended,
	selected,
	onSelect,
}: {
	state: DemoState;
	taxi: Taxi;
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
				{taxi.model}, {taxi.seats} seats. {fareOf(taxi)}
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

function fareOf({ pricing }: Taxi): string {
	const free =
		pricing.baseFareMinor === 0 &&
		pricing.perKilometerMinor === 0 &&
		pricing.perMinuteMinor === 0;
	return free
		? "Rides free of charge."
		: `Fare ${moneyOf(pricing.baseFareMinor, pricing.currency)} + ${moneyOf(pricing.perKilometerMinor, pricing.currency)}/km + ${moneyOf(pricing.perMinuteMinor, pricing.currency)}/min.`;
}

// The fee for one assignment above the included ones: a fraction of a cent, so with more digits
function perAssignmentOf(plan: BillingPlan): string {
	return new Intl.NumberFormat(undefined, {
		style: "currency",
		currency: plan.currency,
		maximumFractionDigits: 4,
	}).format(plan.feePerThousandExtraAssignmentsMinor / 100 / 1000);
}
