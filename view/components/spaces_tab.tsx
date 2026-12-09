import { useState } from "react";
import type {
	CoordinatorTask,
	Coverage,
	DemoCommand,
	Zone,
} from "../../demo/autonomous_taxi/demo_events";
import { type DemoState, sharedLock } from "../library/demo_state";
import { type DistanceUnit, distanceOf } from "../library/units";
import type { ViewConfig } from "../view_config";

// The Feeds tab: feeds as their owners see them, grouped by owner: coverage, access, who can read
// the feed's space, the answer window, and for a private feed whether this page's rider may post.
// Changing the answer window publishes the owner's feed declaration again, which the coordinator
// picks up from the firehose. Feeds overlap, so one request can go to several; the feeds the
// current request went to are tagged. A click on a feed's name points it out on the map. While
// several people use the demo, the answer windows and the allowlists cannot be changed.
// Used by: components/demo_view.tsx

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Tab
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

interface FeedsTabProps {
	state: DemoState;
	task?: CoordinatorTask;
	config: ViewConfig;
	// Kilometers or miles in a feed's radius
	unit: DistanceUnit;
	focusedZone?: string;
	onFocusZone(uri: string): void;
	send(command: DemoCommand): Promise<void>;
}

export default function FeedsTab({
	state,
	task,
	config,
	unit,
	focusedZone,
	onFocusZone,
	send,
}: FeedsTabProps) {
	const owners = [...new Set(state.zones.map(({ ownerName }) => ownerName))];
	const locked = sharedLock(state);
	return (
		<>
			<p className="panel-intro">
				Interest groups publish feed declarations in their own repos. The
				coordinator backs each feed with a permissioned space and routes a
				request into every feed that covers its pickup.
			</p>
			{owners.map((owner) => (
				<section key={owner} className="panel-section">
					<header className="panel-section__header">
						<h2>{owner}</h2>
					</header>
					<ul>
						{state.zones
							.filter(({ ownerName }) => ownerName === owner)
							.map((feed) => (
								<FeedRow
									key={feed.uri}
									feed={feed}
									unit={unit}
									// The taxis of the operators on the feed follow it
									taxiCount={
										state.taxis.filter(({ operatorDid }) =>
											feed.operatorDids.includes(operatorDid),
										).length
									}
									routed={task?.dispatchedZones.includes(feed.uri) ?? false}
									focused={feed.uri === focusedZone}
									onFocus={() => onFocusZone(feed.uri)}
									slider={config.answerWindowSlider}
									locked={locked}
									send={send}
								/>
							))}
					</ul>
				</section>
			))}
		</>
	);
}

function FeedRow({
	feed,
	unit,
	taxiCount,
	routed,
	focused,
	onFocus,
	slider,
	locked,
	send,
}: {
	feed: Zone;
	unit: DistanceUnit;
	taxiCount: number;
	routed: boolean;
	focused: boolean;
	onFocus(): void;
	slider: ViewConfig["answerWindowSlider"];
	// Why the feed's settings cannot be changed now, if they cannot
	locked?: string;
	send(command: DemoCommand): Promise<void>;
}) {
	// The value under the slider's thumb while it is moved
	const [draftMs, setDraftMs] = useState<number>();
	const shownMs = draftMs ?? feed.answerWindowMs;
	const commit = () => {
		if (draftMs === undefined) {
			return;
		}
		if (draftMs !== feed.answerWindowMs) {
			send({
				type: "setAnswerWindow",
				zoneUri: feed.uri,
				answerWindowMs: draftMs,
			});
		}
		setTimeout(() => setDraftMs(undefined), slider.holdMs);
	};

	return (
		<li className={`feed-row${focused ? " is-focused" : ""}`}>
			<div className="feed-row__title">
				<button
					type="button"
					className="link-button"
					aria-pressed={focused}
					title="Show on the map"
					onClick={onFocus}
				>
					{feed.displayName}
				</button>
				<span className={`access-tag access-tag--${feed.access}`}>
					{feed.access === "private" ? "Private" : "Public"}
				</span>
				{
					// Rides must start and end in the zone (ADR-014)
				}
				{feed.coversWholeTask === true && (
					<span
						className="access-tag access-tag--private"
						title="Takes only rides whose pickup and drop-off both lie in the zone"
					>
						Whole rides
					</span>
				)}
				{routed && <span className="routed-tag">got the request</span>}
			</div>
			<p className="feed-row__facts">
				{coverageOf(feed.coverage, unit)}. {taxiCount} subscribed taxi
				{taxiCount === 1 ? "" : "s"} can read it
				{feed.access === "private" ? ", each on the owner's allowlist" : ""}.
			</p>
			<label className="slider-field" title={locked}>
				<span>
					Answer window <strong>{(shownMs / 1000).toFixed(1)} s</strong>
				</span>
				<input
					type="range"
					disabled={locked !== undefined}
					min={slider.minMs}
					max={slider.maxMs}
					step={slider.stepMs}
					value={shownMs}
					onChange={(event) => setDraftMs(Number(event.target.value))}
					onPointerUp={commit}
					onKeyUp={commit}
				/>
			</label>
			{feed.access === "private" && (
				<label className="toggle-field" title={locked}>
					<input
						type="checkbox"
						disabled={locked !== undefined}
						checked={feed.riderAllowed ?? false}
						onChange={(event) =>
							send({
								type: "setRiderAllowed",
								zoneUri: feed.uri,
								allowed: event.target.checked,
							})
						}
					/>
					<span>Your rider may post requests here</span>
				</label>
			)}
		</li>
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// A coverage in words: a circle's radius, a polygon's corners
function coverageOf(coverage: Coverage, unit: DistanceUnit): string {
	return coverage.$type === "com.hivemind-network.defs#geoCircle"
		? `Circle, ${distanceOf(coverage.radiusMeters, unit)} radius`
		: `Polygon, ${coverage.points.length} corners`;
}
