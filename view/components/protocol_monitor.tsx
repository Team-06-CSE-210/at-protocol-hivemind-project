import { type PointerEvent, useState } from "react";
import type { RequestMonitorView } from "../../demo/autonomous_taxi/demo_events";

// The protocol monitor at the top of the Info tab: how the network's requests went in the
// coordinator's latest assignment rounds, as two small line charts one below the other. The upper
// one: of the requests assigned in a round, the share that needed one search, two or three (each
// later search asks more taxis). The lower one: of the requests decided in a round, the share
// that was assigned and the share that found no taxi. Every round adds up to 100%; a round in
// which nothing was decided continues the lines and carries no dot. The legend shows the shares
// since the demo started, or those of the round under the pointer. The time axis is real time:
// a round lasts as long as the coordinator's assignment interval at the current speed.
// Drawn as plain SVG, no chart library.
// Used by: components/info_tab.tsx

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// The drawing, in SVG units (pixels at the sidebar's width): the plot inside its margins, which
// hold the percent labels on the left and the time labels below
const PLOT = {
	width: 382,
	height: 124,
	left: 34,
	right: 8,
	top: 8,
	bottom: 19,
};
const PERCENT_TICKS = [0, 50, 100];
// A time label every this many rounds, counted back from now
const ROUNDS_PER_TIME_TICK = 6;
// Seconds are shown up to this many, minutes beyond
const MAX_SECONDS_SHOWN = 600;

interface Series {
	label: string;
	// A CSS colour, from the variables in globals.css
	color: string;
	// Told apart by more than colour where two colours are close for some viewers
	dashed?: boolean;
}

const SEARCH_SERIES: Series[] = [
	{ label: "1st search", color: "var(--series-1)" },
	{ label: "2nd search", color: "var(--series-2)" },
	{ label: "3rd search", color: "var(--series-3)" },
];
const OUTCOME_SERIES: Series[] = [
	{ label: "Assigned", color: "var(--ok)" },
	{ label: "No taxi found", color: "var(--danger)", dashed: true },
];

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Monitor
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export default function ProtocolMonitor({
	monitor,
	rounds,
}: {
	// None until the runner sends it
	monitor?: RequestMonitorView;
	// Rounds the charts have room for; the runner sends about as many
	rounds: number;
}) {
	if (monitor === undefined) {
		return (
			<section className="panel-section">
				<p className="empty-note">Waiting for the first assignment round.</p>
			</section>
		);
	}
	const steps = monitor.steps.slice(-rounds);
	return (
		<section className="panel-section monitor">
			<ShareChart
				title="Searches needed"
				about="Of the requests assigned in a round, after which search. Each later search asks more taxis."
				series={SEARCH_SERIES}
				steps={steps.map(({ assignedBySearch }) => assignedBySearch)}
				totals={monitor.totals.assignedBySearch}
				summaryOf={(counts) => `${sumOf(counts)} assigned`}
				stepMs={monitor.stepMs}
				rounds={rounds}
			/>
			<ShareChart
				title="Requests assigned"
				about="Of the requests decided in a round: a taxi was assigned, or the widest search found none."
				series={OUTCOME_SERIES}
				steps={steps.map(({ assignedBySearch, unassigned }) => [
					sumOf(assignedBySearch),
					unassigned,
				])}
				totals={[
					sumOf(monitor.totals.assignedBySearch),
					monitor.totals.unassigned,
				]}
				summaryOf={(counts) => `${counts[0] ?? 0} of ${sumOf(counts)} assigned`}
				stepMs={monitor.stepMs}
				rounds={rounds}
			/>
		</section>
	);
}

// One chart: each series' share of a round's requests, round by round
function ShareChart({
	title,
	about,
	series,
	steps,
	totals,
	summaryOf,
	stepMs,
	rounds,
}: {
	title: string;
	// What 100% is, for the tooltip of the title
	about: string;
	series: Series[];
	// Per round, oldest first: how many requests fall to each series
	steps: number[][];
	// The same since the demo started
	totals: number[];
	// The counts of a round, or the totals, in words
	summaryOf(counts: number[]): string;
	stepMs: number;
	rounds: number;
}) {
	// The round under the pointer, as an index into steps
	const [hovered, setHovered] = useState<number>();
	const right = PLOT.width - PLOT.right;
	const bottom = PLOT.height - PLOT.bottom;
	const roundWidth = (right - PLOT.left) / Math.max(1, rounds - 1);
	// The newest round is at the right edge
	const xOf = (index: number) =>
		right - (steps.length - 1 - index) * roundWidth;
	const yOf = (percent: number) =>
		bottom - (percent / 100) * (bottom - PLOT.top);

	// Each round's shares; a round without requests continues the one before
	let latest: number[] | undefined;
	const shares = steps.map((counts) => {
		latest = sharesOf(counts) ?? latest;
		return latest;
	});
	const shown = hovered === undefined ? undefined : steps[hovered];
	const shownShares =
		hovered === undefined ? sharesOf(totals) : shares[hovered];
	const context =
		hovered === undefined || shown === undefined
			? `Since the start · ${summaryOf(totals)}`
			: `${agoOf((steps.length - 1 - hovered) * stepMs)} · ${
					sumOf(shown) === 0 ? "none decided" : summaryOf(shown)
				}`;

	const hover = (event: PointerEvent<SVGSVGElement>) => {
		const box = event.currentTarget.getBoundingClientRect();
		const x = ((event.clientX - box.left) / box.width) * PLOT.width;
		const index = steps.length - 1 - Math.round((right - x) / roundWidth);
		setHovered(
			steps.length === 0
				? undefined
				: Math.min(steps.length - 1, Math.max(0, index)),
		);
	};

	return (
		<figure className="share-chart">
			<figcaption className="share-chart__caption">
				<h3 title={about}>{title}</h3>
				<span className="share-chart__context">{context}</span>
			</figcaption>
			<ul className="share-chart__legend">
				{series.map(({ label, color, dashed }, index) => (
					<li key={label}>
						<svg viewBox="0 0 16 8" aria-hidden="true">
							<line
								x1="1"
								y1="4"
								x2="15"
								y2="4"
								stroke={color}
								strokeDasharray={dashed ? "4 3" : undefined}
							/>
						</svg>
						{label}
						<strong>
							{shownShares === undefined
								? "–"
								: `${Math.round(shownShares[index] ?? 0)}%`}
						</strong>
					</li>
				))}
			</ul>
			<svg
				className="share-chart__plot"
				viewBox={`0 0 ${PLOT.width} ${PLOT.height}`}
				role="img"
				aria-label={`${title}, share per assignment round. ${context}.`}
				onPointerMove={hover}
				onPointerLeave={() => setHovered(undefined)}
			>
				{PERCENT_TICKS.map((percent) => (
					<g key={percent}>
						<line
							className="share-chart__grid"
							x1={PLOT.left}
							x2={right}
							y1={yOf(percent)}
							y2={yOf(percent)}
						/>
						<text
							className="share-chart__tick"
							x={PLOT.left - 6}
							y={yOf(percent)}
							textAnchor="end"
							dominantBaseline="middle"
						>
							{percent}%
						</text>
					</g>
				))}
				{timeTicksOf(rounds).map((back) => (
					<text
						key={back}
						className="share-chart__tick"
						x={right - back * roundWidth}
						y={PLOT.height - 4}
						textAnchor={back === 0 ? "end" : "middle"}
					>
						{back === 0 ? "now" : `−${durationOf(back * stepMs)}`}
					</text>
				))}
				{shares.every((round) => round === undefined) && (
					<text
						className="share-chart__empty"
						x={(PLOT.left + right) / 2}
						y={(PLOT.top + bottom) / 2}
						textAnchor="middle"
						dominantBaseline="middle"
					>
						No request decided yet
					</text>
				)}
				{hovered !== undefined && (
					<line
						className="share-chart__cursor"
						x1={xOf(hovered)}
						x2={xOf(hovered)}
						y1={PLOT.top}
						y2={bottom}
					/>
				)}
				{series.map(({ label, color, dashed }, seriesIndex) => (
					<g key={label}>
						<polyline
							className="share-chart__line"
							stroke={color}
							strokeDasharray={dashed ? "5 4" : undefined}
							points={shares
								.flatMap((round, index) =>
									round === undefined
										? []
										: [`${xOf(index)},${yOf(round[seriesIndex] ?? 0)}`],
								)
								.join(" ")}
						/>
						{
							// A dot where a round had requests of its own; larger under the pointer
						}
						{shares.map((round, index) => {
							const own = sumOf(steps[index] ?? []) > 0;
							if (round === undefined || (!own && index !== hovered)) {
								return null;
							}
							return (
								<circle
									// biome-ignore lint/suspicious/noArrayIndexKey: a round has no name but its place
									key={index}
									className="share-chart__dot"
									cx={xOf(index)}
									cy={yOf(round[seriesIndex] ?? 0)}
									r={index === hovered ? 4.5 : 3}
									fill={color}
								/>
							);
						})}
					</g>
				))}
			</svg>
			{
				// The same numbers for a screen reader. Hidden through a box around the table: a table
				// takes the size of its content, whatever size it is given, and its caption lies
				// outside what the table itself clips
			}
			<div className="visually-hidden">
				<table>
					<caption>{title}, requests per assignment round</caption>
					<thead>
						<tr>
							<th scope="col">Round</th>
							{series.map(({ label }) => (
								<th key={label} scope="col">
									{label}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{steps.map((counts, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: a round has no name but its place
							<tr key={index}>
								<th scope="row">
									{agoOf((steps.length - 1 - index) * stepMs)}
								</th>
								{series.map(({ label }, seriesIndex) => (
									<td key={label}>{counts[seriesIndex] ?? 0}</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</figure>
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

function sumOf(counts: number[]): number {
	return counts.reduce((sum, count) => sum + count, 0);
}

// Each count's share of all, in percent; none when there is nothing to share
function sharesOf(counts: number[]): number[] | undefined {
	const all = sumOf(counts);
	return all === 0 ? undefined : counts.map((count) => (100 * count) / all);
}

// The rounds that get a time label, as rounds back from now
function timeTicksOf(rounds: number): number[] {
	const ticks: number[] = [];
	for (let back = 0; back < rounds; back += ROUNDS_PER_TIME_TICK) {
		ticks.push(back);
	}
	return ticks;
}

// A stretch of real time: "40 s" or "12 min"
function durationOf(ms: number): string {
	const seconds = ms / 1_000;
	return seconds < MAX_SECONDS_SHOWN
		? `${Math.round(seconds)} s`
		: `${Math.round(seconds / 60)} min`;
}

// When a round began, counted back from the one under way
function agoOf(ms: number): string {
	return ms === 0 ? "This round" : `${durationOf(ms)} ago`;
}
