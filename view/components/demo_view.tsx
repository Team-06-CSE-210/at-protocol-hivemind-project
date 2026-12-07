"use client";

import dynamic from "next/dynamic";
import {
	memo,
	useCallback,
	useEffect,
	useReducer,
	useRef,
	useState,
} from "react";
import type {
	Bounds,
	CrowdStats,
	DemoCommand,
	DemoEvent,
	DemoSetup,
	GeoPoint,
	NextTimeScale,
} from "../../demo/autonomous_taxi/demo_events";
import { postCommand } from "../library/demo_commands";
import { applyDemoEvent, EMPTY_DEMO_STATE } from "../library/demo_state";
import { DEFAULT_VIEW_CONFIG } from "../view_config";
import MessagesTab from "./messages_tab";
import OperatorsTab from "./operators_tab";
import PlainProtocolInspector from "./protocol_steps";
import RideTab from "./ride_panel";
import FeedsTab from "./spaces_tab";

// The demo page: a view of the protocol, not the rider's app. It follows the demo runner's event
// stream (demo/autonomous_taxi/run_demo.ts) and shows it on the map, in four tabs (the rider's
// app, the feeds, the operators with their billing and taxis, the message types) and in the inspector at the
// bottom, which lists every step on the protocol. The page drives the runner with commands
// (library/demo_commands.ts). The browser reconnects on its own if the stream drops; the runner
// then sends a fresh snapshot.
//
// The taxis move many times a second, so the events of one frame are applied in one update of
// the page, and the inspector, which no taxi move changes, is left out of those updates.
// Used by: app/page.tsx

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Leaflet needs the browser, so the map loads on the client only
const DemoMap = dynamic(() => import("./demo_map"), { ssr: false });

const TABS = [
	{ id: "ride", label: "Ride" },
	{ id: "spaces", label: "Feeds" },
	{ id: "operators", label: "Operators & billing" },
	{ id: "messages", label: "Messages" },
] as const;

type TabId = (typeof TABS)[number]["id"];

const config = DEFAULT_VIEW_CONFIG;

// The inspector renders again only when its steps or the current request change, not on every
// taxi move: it must be given nothing that is made anew on each render
const ProtocolInspector = memo(PlainProtocolInspector);

// Where the browser keeps the viewer's choice of day or night mode
const THEME_KEY = "hivemind-demo-theme";

// How long the time-scale slider waits for its value to settle before it sends it
const TIME_SCALE_SETTLE_MS = 250;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Page
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export default function DemoView() {
	// One update applies all the events of a frame, in the order they came
	const [state, dispatch] = useReducer(
		(current: typeof EMPTY_DEMO_STATE, events: DemoEvent[]) =>
			events.reduce(
				(next, event) => applyDemoEvent(next, event, config.maxSteps),
				current,
			),
		EMPTY_DEMO_STATE,
	);
	const [connected, setConnected] = useState(false);
	const [tab, setTab] = useState<TabId>("ride");
	// The feed pointed out on the map, from the Feeds tab or a "Routed to" chip
	const [focusedZone, setFocusedZone] = useState<string>();
	// A refused command, until dismissed or the next one
	const [error, setError] = useState<string>();
	const [dark, toggleDark] = useTheme();
	// The taxi pointed out on the map from the Operators tab, for a moment
	const [focusedTaxi, setFocusedTaxi] = useState<{
		did: string;
		token: number;
	}>();
	// The taxi whose details the Operators tab shows; picked there or by a click on the map,
	// which also opens the tab. Picking one flies the map to it
	const [selectedTaxi, setSelectedTaxi] = useState<string>();
	const selectTaxi = useCallback((did: string | undefined) => {
		setSelectedTaxi(did);
		if (did !== undefined) {
			setFocusedTaxi({ did, token: Date.now() });
		}
	}, []);
	// The pickup or the destination picked in the Ride tab: the map flies to it
	const [focusedPlace, setFocusedPlace] = useState<{
		point: GeoPoint;
		token: number;
	}>();
	const showPlace = useCallback(
		(point: GeoPoint) => setFocusedPlace({ point, token: Date.now() }),
		[],
	);
	useEffect(() => {
		if (focusedTaxi === undefined) {
			return;
		}
		const timer = setTimeout(
			() => setFocusedTaxi(undefined),
			config.taxiFocusMs,
		);
		return () => clearTimeout(timer);
	}, [focusedTaxi]);

	// Follow the event stream while the page is open. Events wait for the browser's next frame
	// and are applied together, so the page shows them at most one frame late. A browser draws
	// no frames for a tab in the background: its events wait until the tab is shown again
	useEffect(() => {
		const source = new EventSource(config.eventsUrl);
		const waiting: DemoEvent[] = [];
		let frame: number | undefined;
		source.onopen = () => setConnected(true);
		source.onerror = () => setConnected(false);
		source.onmessage = (message) => {
			waiting.push(JSON.parse(message.data) as DemoEvent);
			frame ??= requestAnimationFrame(() => {
				frame = undefined;
				dispatch(waiting.splice(0));
			});
		};
		return () => {
			source.close();
			if (frame !== undefined) {
				cancelAnimationFrame(frame);
			}
		};
	}, []);

	const send = useCallback(async (command: DemoCommand) => {
		setError(undefined);
		setError(await postCommand(command));
	}, []);
	const focusZone = useCallback(
		(uri: string) =>
			setFocusedZone((current) => (current === uri ? undefined : uri)),
		[],
	);

	const task =
		state.ride === undefined ? undefined : state.tasks[state.ride.taskId];
	const ready = state.zones.length > 0;

	return (
		<div className="demo-page">
			<Header
				connected={connected}
				routing={state.routing}
				anomalies={state.anomalies}
				timeScale={state.timeScale}
				nextTimeScale={state.nextTimeScale}
				timeScaleLimits={state.limits?.timeScale}
				crowd={state.crowd}
				dark={dark}
				onToggleDark={toggleDark}
				onTimeScale={(timeScale) => send({ type: "setTimeScale", timeScale })}
			/>

			{error !== undefined && (
				<div className="error-banner" role="alert">
					{error}
					<button
						type="button"
						className="text-button"
						onClick={() => setError(undefined)}
					>
						Dismiss
					</button>
				</div>
			)}

			<main className="workspace">
				<div className="map-stage">
					{state.setup !== undefined && <SetupProgress setup={state.setup} />}
					<DemoMap
						state={state}
						task={task}
						focusedZone={focusedZone}
						config={config}
						dark={dark}
						focusedTaxi={focusedTaxi}
						focusedPlace={focusedPlace}
						onSelectTaxi={(did) => {
							setTab("operators");
							selectTaxi(did);
						}}
						onPickup={(point) => send({ type: "setPickup", point })}
						onDropoff={(point) => send({ type: "setDropoff", point })}
					/>
				</div>
				<aside className="sidebar" aria-label="Controls and state">
					<div className="tabs" role="tablist">
						{TABS.map(({ id, label }) => (
							<button
								key={id}
								type="button"
								role="tab"
								aria-selected={tab === id}
								className={`tab${tab === id ? " is-active" : ""}`}
								onClick={() => setTab(id)}
							>
								{label}
							</button>
						))}
					</div>
					<div className="sidebar__content" role="tabpanel">
						{!ready && (
							<p className="empty-note">
								{state.setup === undefined
									? "Waiting for the demo runner. Start it with npm run demo in the repository root."
									: "The demo runner is starting: the taxis and riders come online one by one."}
							</p>
						)}
						{ready && tab === "ride" && (
							<RideTab
								state={state}
								task={task}
								config={config}
								focusedZone={focusedZone}
								onFocusZone={focusZone}
								onShowPlace={showPlace}
								send={send}
							/>
						)}
						{ready && tab === "spaces" && (
							<FeedsTab
								state={state}
								task={task}
								config={config}
								focusedZone={focusedZone}
								onFocusZone={focusZone}
								send={send}
							/>
						)}
						{ready && tab === "operators" && (
							<OperatorsTab
								state={state}
								send={send}
								selectedTaxi={selectedTaxi}
								onSelectTaxi={selectTaxi}
							/>
						)}
						{ready && tab === "messages" && <MessagesTab state={state} />}
					</div>
				</aside>
			</main>

			<ProtocolInspector
				steps={state.steps}
				currentTaskId={state.ride?.taskId}
				config={config}
			/>
		</div>
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Parts
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

// Day or night mode: the viewer's last choice (kept in the browser), else what the system
// prefers. Set as data-theme on <html> after the page loads, where globals.css picks the colours
function useTheme(): [boolean, () => void] {
	const [dark, setDark] = useState(false);
	useEffect(() => {
		let stored: string | null = null;
		try {
			stored = window.localStorage.getItem(THEME_KEY);
		} catch {
			// No storage (a private window): the system's preference decides
		}
		setDark(
			stored === null
				? window.matchMedia("(prefers-color-scheme: dark)").matches
				: stored === "dark",
		);
	}, []);
	useEffect(() => {
		document.documentElement.dataset.theme = dark ? "dark" : "light";
	}, [dark]);
	const toggle = useCallback(
		() =>
			setDark((current) => {
				try {
					window.localStorage.setItem(THEME_KEY, current ? "light" : "dark");
				} catch {
					// Not kept; the choice still holds for this visit
				}
				return !current;
			}),
		[],
	);
	return [dark, toggle];
}

// The name, what the page is, and the state of the run: the time scale (sent when the slider is
// let go), the route service, anomalies on the protocol, the connection to the runner
function Header({
	connected,
	routing,
	anomalies,
	timeScale,
	nextTimeScale,
	timeScaleLimits,
	crowd,
	dark,
	onToggleDark,
	onTimeScale,
}: {
	connected: boolean;
	routing?: string;
	anomalies: number;
	timeScale: number;
	// A new time scale the runner applies at the next assignment round
	nextTimeScale?: NextTimeScale;
	// What the runner takes; none before its first snapshot
	timeScaleLimits?: Bounds;
	// The crowd of riders besides the page's, if the runner has one
	crowd?: CrowdStats;
	dark: boolean;
	onToggleDark(): void;
	onTimeScale(timeScale: number): void;
}) {
	const [value, setValue] = useState(nextTimeScale?.timeScale ?? timeScale);
	useEffect(
		() => setValue(nextTimeScale?.timeScale ?? timeScale),
		[timeScale, nextTimeScale],
	);
	// Send the value once it has stopped changing, however it changed (dragging, keys, a click on
	// the track), so the header never shows a speed the runner did not get. The callback is read
	// from a ref: the page re-renders on every taxi move, which would restart the wait
	const onTimeScaleRef = useRef(onTimeScale);
	onTimeScaleRef.current = onTimeScale;
	useEffect(() => {
		if (value === (nextTimeScale?.timeScale ?? timeScale)) {
			return;
		}
		const sending = setTimeout(
			() => onTimeScaleRef.current(value),
			TIME_SCALE_SETTLE_MS,
		);
		return () => clearTimeout(sending);
	}, [value, timeScale, nextTimeScale]);
	return (
		<header className="app-header">
			<div className="app-header__brand">
				<h1 className="wordmark">Hivemind</h1>
				<span className="app-header__scenario">
					Autonomous taxis, San Diego · protocol view
				</span>
			</div>
			<div className="app-header__controls">
				{/* The runner applies a new speed at the next assignment round, so the offers of
				    one round all count in the same simulated seconds; the slider shows the speed
				    asked for, and keeps its size whatever it shows */}
				<label className="slider-field slider-field--header">
					<span>
						Simulated time <strong>{value}× real time</strong>
					</span>
					<input
						type="range"
						min={timeScaleLimits?.min ?? value}
						max={timeScaleLimits?.max ?? value}
						value={value}
						disabled={!connected}
						onChange={(event) => setValue(Number(event.target.value))}
					/>
				</label>
				<span className="header-fact">
					Routes: {routing ?? "straight lines"}
				</span>
				{crowd !== undefined && (
					<span
						className="header-fact"
						title={`Besides the rider on this page, ${crowd.riders} riders ask for rides in the public zones, one after another. Of their ${crowd.requests} requests so far, ${crowd.assigned} got a taxi, ${crowd.completed} rides were completed, ${crowd.noOffers} found no taxi and ${crowd.otherEnds} ended otherwise.`}
					>
						Crowd: {crowd.riders} riders · {crowd.completed} of {crowd.requests}{" "}
						rides done
					</span>
				)}
				<span
					className={`header-fact${anomalies > 0 ? " is-warn" : ""}`}
					title="The coordinator checks every step against the rules of the protocol and logs a step that breaks one as an anomaly. Filter the inspector by Anomalies to see them."
				>
					<span className="header-fact__dot" aria-hidden="true" />
					{anomalies === 0
						? "Protocol rules kept"
						: `${anomalies} protocol anomal${anomalies === 1 ? "y" : "ies"}`}
				</span>
				<span
					className={`header-fact${connected ? "" : " is-warn"}`}
					role="status"
				>
					<span className="header-fact__dot" aria-hidden="true" />
					{connected ? "Runner connected" : "Runner offline, reconnecting"}
				</span>
				<button
					type="button"
					className="theme-toggle"
					aria-pressed={dark}
					title={dark ? "Switch to day mode" : "Switch to night mode"}
					onClick={onToggleDark}
				>
					<span aria-hidden="true">{dark ? "☀" : "☾"}</span>
					{dark ? "Day" : "Night"}
				</button>
			</div>
		</header>
	);
}

// While the runner starts: how many taxis and riders are online, over the map. Setting up an
// account and its records takes a few calls to the PDS each, so a large demo needs a while
function SetupProgress({ setup }: { setup: DemoSetup }) {
	const done = setup.taxisReady + setup.ridersReady;
	const total = setup.taxis + setup.riders;
	return (
		<div className="setup-progress" role="status">
			<strong>Starting the demo: waiting for the agents</strong>
			<span>
				{setup.taxisReady} of {setup.taxis} taxis online
				{setup.riders > 0 &&
					` · ${setup.ridersReady} of ${setup.riders} riders registered`}
			</span>
			<progress max={Math.max(total, 1)} value={done} />
		</div>
	);
}
