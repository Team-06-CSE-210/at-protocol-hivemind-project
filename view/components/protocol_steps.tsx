import { useState } from "react";
import type {
	ProtocolStep,
	StepCategory,
} from "../../demo/autonomous_taxi/demo_events";
import { NSID_PREFIX } from "../library/message_types";
import type { DistanceUnit } from "../library/units";
import type { ViewConfig } from "../view_config";

// The protocol inspector at the bottom of the page: every step on the protocol with its time,
// newest first. Records written and calls made, when a task reached its next step (timing), and
// every record that breaks a rule (anomaly), from the coordinator's protocol log. Filters by who
// acted (Ctrl+click or Cmd+click on a filter shows that one alone), the current request only, and
// the log entry each step comes from (the observer's JSON line, as
// core/coordinator/runtime/protocol_observer.ts writes it). A click on a step shows its record on
// the right. Only the demo sees all of this: the observer reads every space with the
// coordinator's account; no participant can. Drag the top edge to resize; Hide leaves only the
// bar, with its filters and switches (among them the page's choice of kilometers or miles).
// Used by: components/demo_view.tsx

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const CATEGORIES: { category: StepCategory; label: string }[] = [
	{ category: "rider", label: "Rider" },
	{ category: "coordinator", label: "Coordinator" },
	{ category: "taxi", label: "Taxis" },
	{ category: "timing", label: "Timings" },
	{ category: "setup", label: "Setup" },
	{ category: "anomaly", label: "Anomalies" },
];
const CATEGORY_LABEL = Object.fromEntries(
	CATEGORIES.map(({ category, label }) => [category, label]),
) as Record<StepCategory, string>;

// Time of day of a step, to the millisecond: steps of one task are often milliseconds apart
const TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	fractionalSecondDigits: 3,
	hour12: false,
});

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Inspector
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

interface ProtocolInspectorProps {
	steps: ProtocolStep[];
	// Task of the ride in the Ride tab
	currentTaskId?: string;
	config: ViewConfig;
	// Kilometers or miles on the whole page, and the viewer's switch between them: it sits here,
	// with the page's other switches
	unit: DistanceUnit;
	onUnit(unit: DistanceUnit): void;
}

export default function ProtocolInspector({
	steps,
	currentTaskId,
	config,
	unit,
	onUnit,
}: ProtocolInspectorProps) {
	const { initial, min, maxShare } = config.inspectorHeight;
	const [height, setHeight] = useState(initial);
	const [dragging, setDragging] = useState(false);
	// Hidden: only the bar with its filters and switches is left, the steps are out of the way
	const [collapsed, setCollapsed] = useState(false);
	const [hidden, setHidden] = useState<Set<StepCategory>>(new Set());
	const [currentOnly, setCurrentOnly] = useState(false);
	const [showLog, setShowLog] = useState(false);
	const [selectedId, setSelectedId] = useState<number>();

	const shown = steps
		.filter(
			(step) =>
				!hidden.has(step.category) &&
				(!currentOnly ||
					(currentTaskId !== undefined && step.taskId === currentTaskId)),
		)
		.reverse();
	const selected = steps.find(({ id }) => id === selectedId);

	const maxHeight = () => Math.round(window.innerHeight * maxShare);
	const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
		event.preventDefault();
		const startY = event.clientY;
		const startHeight = height;
		setDragging(true);
		const move = (moveEvent: PointerEvent) =>
			setHeight(
				Math.min(
					maxHeight(),
					Math.max(min, startHeight + startY - moveEvent.clientY),
				),
			);
		const stop = () => {
			setDragging(false);
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", stop);
		};
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", stop);
	};
	// Ctrl or Cmd with the click: only this category; again on the only one shown: all of them
	const solo = (category: StepCategory) =>
		setHidden((current) => {
			const others = CATEGORIES.map((entry) => entry.category).filter(
				(other) => other !== category,
			);
			const alreadySolo =
				!current.has(category) && others.every((other) => current.has(other));
			return new Set(alreadySolo ? [] : others);
		});
	const toggle = (category: StepCategory) =>
		setHidden((current) => {
			const next = new Set(current);
			if (!next.delete(category)) {
				next.add(category);
			}
			return next;
		});

	return (
		<section
			className={`inspector${collapsed ? " is-collapsed" : ""}`}
			style={collapsed ? undefined : { height }}
			aria-labelledby="inspector-heading"
		>
			{
				// A pointer-only resize handle, while the steps show
			}
			{!collapsed && (
				<div
					className={`inspector__resize${dragging ? " is-dragging" : ""}`}
					onPointerDown={startResize}
					title="Drag to resize"
				/>
			)}
			<header className="inspector__bar">
				<h2 id="inspector-heading">Protocol inspector</h2>
				<span className="inspector__count">
					{shown.length} of {steps.length} steps
				</span>
				<fieldset className="inspector__filters">
					<legend className="visually-hidden">Filter by who acted</legend>
					{CATEGORIES.map(({ category, label }) => (
						<button
							key={category}
							type="button"
							className={`category-filter is-${category}${hidden.has(category) ? "" : " is-on"}`}
							aria-pressed={!hidden.has(category)}
							title="Click to show or hide. Ctrl+click (⌘+click) to show only this one, again for all."
							onClick={(event) =>
								event.ctrlKey || event.metaKey
									? solo(category)
									: toggle(category)
							}
						>
							{label}
						</button>
					))}
				</fieldset>
				<label className="toggle-field toggle-field--inline">
					<input
						type="checkbox"
						checked={currentOnly}
						disabled={currentTaskId === undefined}
						onChange={(event) => setCurrentOnly(event.target.checked)}
					/>
					Current request only
				</label>
				<label className="toggle-field toggle-field--inline">
					<input
						type="checkbox"
						checked={showLog}
						onChange={(event) => setShowLog(event.target.checked)}
					/>
					Show log entries
				</label>
				<label
					className="toggle-field toggle-field--inline"
					title="Distances on this page in miles and feet instead of kilometers and meters. The protocol's records stay in meters."
				>
					<input
						type="checkbox"
						checked={unit === "mi"}
						onChange={(event) => onUnit(event.target.checked ? "mi" : "km")}
					/>
					Miles
				</label>
				<button
					type="button"
					className="text-button"
					aria-expanded={!collapsed}
					aria-controls="inspector-body"
					onClick={() => setCollapsed(!collapsed)}
				>
					{collapsed ? "Show" : "Hide"}
				</button>
			</header>

			<div className="inspector__body" id="inspector-body" hidden={collapsed}>
				<ol className="trace-list" aria-label="Protocol steps, newest first">
					{shown.length === 0 && (
						<li className="trace-list__empty">
							{steps.length === 0
								? "Nothing yet. Request a ride to watch the protocol traffic."
								: "No step matches the filters."}
						</li>
					)}
					{shown.map((step) => (
						<li key={step.id}>
							<StepRow
								step={step}
								current={
									currentTaskId !== undefined && step.taskId === currentTaskId
								}
								selected={step.id === selectedId}
								showLog={showLog}
								onSelect={() => setSelectedId(step.id)}
							/>
						</li>
					))}
				</ol>
				<div className="trace-detail" aria-live="polite">
					{selected === undefined ? (
						<p className="empty-note">
							Select a step to see its record and its protocol log entry.
						</p>
					) : (
						<StepDetails step={selected} />
					)}
				</div>
			</div>
		</section>
	);
}

// One step: when, who acted, what happened, and where (the place and the record type). Steps of
// the current request carry a magenta edge
function StepRow({
	step,
	current,
	selected,
	showLog,
	onSelect,
}: {
	step: ProtocolStep;
	current: boolean;
	selected: boolean;
	showLog: boolean;
	onSelect(): void;
}) {
	const classes = [
		"trace-row",
		`is-kind-${step.kind}`,
		current ? "is-current" : "",
		selected ? "is-selected" : "",
	]
		.filter(Boolean)
		.join(" ");
	return (
		<button type="button" className={classes} onClick={onSelect}>
			<time className="trace-row__time" dateTime={step.at}>
				{TIME_FORMAT.format(new Date(step.at))}
			</time>
			<span className={`category-mark is-${step.category}`}>
				{CATEGORY_LABEL[step.category]}
			</span>
			<span className="trace-row__title">
				{step.actor !== undefined && <strong>{step.actor} </strong>}
				{step.summary}
			</span>
			<span className="trace-row__route">
				{step.place ?? step.kind}
				{step.record !== undefined && (
					<>
						{" · "}
						<code>{shortNsid(step.record.collection)}</code>
					</>
				)}
			</span>
			{showLog && (
				<span className="trace-row__log">
					{step.logEntry === undefined
						? "a call by the demo runner: not in the protocol log"
						: JSON.stringify(withoutRecord(step.logEntry))}
				</span>
			)}
		</button>
	);
}

// The selected step: where its record lives, the record, and the log entry
function StepDetails({ step }: { step: ProtocolStep }) {
	const { record } = step;
	return (
		<>
			<h3>
				{step.actor === undefined ? "" : `${step.actor} `}
				{step.summary}
			</h3>
			<dl className="trace-detail__facts">
				{record !== undefined && (
					<>
						<dt>Record</dt>
						<dd>
							<code>
								{record.action} {record.collection}
							</code>
						</dd>
						<dt>Where</dt>
						<dd>
							{step.place}
							{record.space !== undefined && (
								<>
									{" "}
									<code>{record.space}</code>
								</>
							)}
						</dd>
						<dt>Author</dt>
						<dd>
							<code>{record.author}</code>
						</dd>
					</>
				)}
				{step.taskId !== undefined && (
					<>
						<dt>Task</dt>
						<dd>
							<code>{step.taskId}</code>
						</dd>
					</>
				)}
			</dl>
			{record?.value !== undefined && (
				<pre className="json">{JSON.stringify(record.value, null, 2)}</pre>
			)}
			{step.logEntry !== undefined && (
				<>
					<h4 className="subheading">Protocol log entry</h4>
					<pre className="json">
						{JSON.stringify(withoutRecord(step.logEntry), null, 2)}
					</pre>
				</>
			)}
		</>
	);
}

// A record type without the prefix every Hivemind lexicon shares
function shortNsid(collection: string): string {
	return collection.startsWith(NSID_PREFIX)
		? collection.slice(NSID_PREFIX.length)
		: collection;
}

// A log entry without the record it carries, which the details show on its own
function withoutRecord(entry: unknown): unknown {
	if (typeof entry !== "object" || entry === null || !("record" in entry)) {
		return entry;
	}
	const { record: _record, ...rest } = entry as Record<string, unknown>;
	return rest;
}
