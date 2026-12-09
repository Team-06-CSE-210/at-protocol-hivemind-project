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
	Presence,
	RiderPlaces,
} from "../../demo/autonomous_taxi/demo_events";
import { postCommand } from "../library/demo_commands";
import {
	applyDemoEvent,
	type DemoState,
	EMPTY_DEMO_STATE,
	sharedLock,
} from "../library/demo_state";
import { currentSession, signOut } from "../library/session";
import { useDistanceUnit } from "../library/units";
import { DEFAULT_VIEW_CONFIG } from "../view_config";
import InfoTab from "./info_tab";
import OperatorsTab from "./operators_tab";
import PlainProtocolInspector from "./protocol_steps";
import RideTab from "./ride_panel";
import SignIn from "./sign_in";
import FeedsTab from "./spaces_tab";

// The demo page: a view of the protocol, not the rider's app. A person signs in first (sign_in.tsx)
// and gets a rider of their own. The page then follows the demo runner's event stream
// (demo/autonomous_taxi/run_demo.ts) and shows it on the map, in four tabs (the rider's app, the
// feeds, the operators with their billing and taxis, the protocol monitor with the message types) and in the inspector at
// the bottom, which lists every step on the protocol: what everyone shares and this person's own,
// never another person's. The page drives the runner with commands (library/demo_commands.ts).
// The browser reconnects on its own if the stream drops; the runner then sends a fresh snapshot.
// A stream the runner refuses (the session ended) sends the person back to the sign-in.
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
	{ id: "info", label: "Info" },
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

// Whether this browser is signed in: not known yet, no (with why, if there is something to say),
// or yes, under a name
type Session =
	| { status: "checking" }
	| { status: "signedOut"; notice?: string }
	| { status: "signedIn"; name: string };

export default function DemoView() {
	const [dark, toggleDark] = useTheme();
	const [session, setSession] = useState<Session>({ status: "checking" });
	useEffect(() => {
		let live = true;
		currentSession().then((check) => {
			if (!live) {
				return;
			}
			setSession(
				"unreachable" in check
					? {
							status: "signedOut",
							notice:
								"The demo runner cannot be reached. Start it with npm run demo in the repository root, then sign in.",
						}
					: check.signedIn
						? { status: "signedIn", name: check.name }
						: { status: "signedOut" },
			);
		});
		return () => {
			live = false;
		};
	}, []);
	const signedOut = useCallback(
		(notice?: string) => setSession({ status: "signedOut", notice }),
		[],
	);

	if (session.status === "checking") {
		return <main className="sign-in" aria-busy="true" />;
	}
	if (session.status === "signedOut") {
		return (
			<SignIn
				notice={session.notice}
				onSignedIn={(name) => setSession({ status: "signedIn", name })}
			/>
		);
	}
	// A new session starts from an empty page
	return (
		<Demo
			key={session.name}
			name={session.name}
			dark={dark}
			onToggleDark={toggleDark}
			onSignedOut={signedOut}
		/>
	);
}

function Demo({
	name,
	dark,
	onToggleDark,
	onSignedOut,
}: {
	// The session's name, as the runner gave it at the sign-in
	name: string;
	dark: boolean;
	onToggleDark(): void;
	// The session ended, and why
	onSignedOut(notice?: string): void;
}) {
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
	// Kilometers or miles, wherever the page shows a distance
	const [unit, setUnit] = useDistanceUnit();
	const [tab, setTab] = useState<TabId>("ride");
	// The feed pointed out on the map, from the Feeds tab or a "Routed to" chip
	const [focusedZone, setFocusedZone] = useState<string>();
	// A refused command, until dismissed or the next one
	const [error, setError] = useState<string>();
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
	// no frames for a tab in the background: its events wait until the tab is shown again.
	// The browser reconnects on its own after a dropped connection; a stream the runner refused
	// stays closed: if the session is over the person signs in again, else the page tries again
	// a little later (the runner is restarting)
	const onSignedOutRef = useRef(onSignedOut);
	onSignedOutRef.current = onSignedOut;
	// While this page signs out, the stream's end is not the sign-out's: the page shows the sign-in
	// only once the runner answered the sign-out, so a new sign-in cannot meet its late answer
	const signingOut = useRef(false);
	// The stream said the session ended while the page signed out
	const endedMeanwhile = useRef(false);
	const [attempt, setAttempt] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new attempt opens a new stream
	useEffect(() => {
		// With the session's cookie, also from a runner on another origin (library/session.ts)
		const source = new EventSource(config.eventsUrl, { withCredentials: true });
		const waiting: DemoEvent[] = [];
		let frame: number | undefined;
		let retry: ReturnType<typeof setTimeout> | undefined;
		let over = false;
		source.onopen = () => setConnected(true);
		source.onerror = () => {
			setConnected(false);
			if (source.readyState !== EventSource.CLOSED || over) {
				return;
			}
			currentSession().then((check) => {
				if (over || signingOut.current) {
					return;
				}
				if ("signedIn" in check && !check.signedIn) {
					onSignedOutRef.current(
						"Your session ended, so your rider was taken down. Sign in again to go on.",
					);
					return;
				}
				retry = setTimeout(
					() => setAttempt((count) => count + 1),
					config.reconnectMs,
				);
			});
		};
		source.onmessage = (message) => {
			const event = JSON.parse(message.data) as DemoEvent;
			// Each answer to a pin this page moved, at once: the frame's update keeps only the
			// latest places, and a move whose answer it skipped would hold its pin there for good
			if (event.type === "riderPlaces") {
				confirmMoves(event.places);
			} else if (event.type === "snapshot" && event.riderPlaces !== undefined) {
				confirmMoves(event.riderPlaces);
			}
			if (event.type === "signedOut") {
				over = true;
				source.close();
				if (signingOut.current) {
					endedMeanwhile.current = true;
				} else {
					onSignedOutRef.current(event.reason);
				}
				return;
			}
			waiting.push(event);
			frame ??= requestAnimationFrame(() => {
				frame = undefined;
				dispatch(waiting.splice(0));
			});
		};
		return () => {
			over = true;
			source.close();
			clearTimeout(retry);
			if (frame !== undefined) {
				cancelAnimationFrame(frame);
			}
		};
	}, [attempt]);

	const send = useCallback(async (command: DemoCommand) => {
		setError(undefined);
		setError(await postCommand(command));
	}, []);
	// Where this page put the pickup or the destination last, until the runner's places show it:
	// the pins stay there, and a ride requested meanwhile goes from there. A refused move takes
	// its pin back only if no later move of the same pin is under way
	const [moved, setMoved] = useState<Partial<Record<Place, GeoPoint>>>({});
	const latestMove = useRef<Partial<Record<Place, number>>>({});
	const move = useCallback(async (place: Place, point: GeoPoint) => {
		const number = (latestMove.current[place] ?? 0) + 1;
		latestMove.current[place] = number;
		setMoved((current) => ({ ...current, [place]: point }));
		setError(undefined);
		const refusal = await postCommand({
			type: place === "pickup" ? "setPickup" : "setDropoff",
			point,
		});
		setError(refusal);
		if (refusal !== undefined && latestMove.current[place] === number) {
			setMoved((current) => without(current, place));
		}
	}, []);
	// The runner's places show a moved pin: it is no longer this page's to hold
	const confirmMoves = useCallback((places: RiderPlaces) => {
		setMoved((current) => {
			let next = current;
			for (const place of ["pickup", "dropoff"] as const) {
				const point = next[place];
				if (point !== undefined && samePoint(point, places[place])) {
					next = without(next, place);
				}
			}
			return next;
		});
	}, []);
	const shown = withMoves(state, moved);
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
				locked={sharedLock(state)}
				crowd={state.crowd}
				you={state.you?.name ?? name}
				presence={state.presence}
				dark={dark}
				onToggleDark={onToggleDark}
				onTimeScale={(timeScale) => send({ type: "setTimeScale", timeScale })}
				onSignOut={async () => {
					if (signingOut.current) {
						return;
					}
					signingOut.current = true;
					setError(undefined);
					// Signed out once the runner says so, or once the stream said the session ended
					if ((await signOut()) || endedMeanwhile.current) {
						onSignedOut("Signed out. Your rider was taken down.");
						return;
					}
					signingOut.current = false;
					setError(
						"Signing out did not go through: the demo runner did not answer. Try again.",
					);
				}}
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
						state={shown}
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
						onPickup={(point) => move("pickup", point)}
						onDropoff={(point) => move("dropoff", point)}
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
								state={shown}
								task={task}
								config={config}
								unit={unit}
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
								unit={unit}
								focusedZone={focusedZone}
								onFocusZone={focusZone}
								send={send}
							/>
						)}
						{ready && tab === "operators" && (
							<OperatorsTab
								state={state}
								unit={unit}
								send={send}
								selectedTaxi={selectedTaxi}
								onSelectTaxi={selectTaxi}
							/>
						)}
						{ready && tab === "info" && (
							<InfoTab state={state} monitorRounds={config.monitorRounds} />
						)}
					</div>
				</aside>
			</main>

			<ProtocolInspector
				steps={state.steps}
				currentTaskId={state.ride?.taskId}
				config={config}
				unit={unit}
				onUnit={setUnit}
			/>
		</div>
	);
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Moves not yet confirmed
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

type Place = "pickup" | "dropoff";

function samePoint(a: GeoPoint, b: GeoPoint): boolean {
	return a.latE7 === b.latE7 && a.lonE7 === b.lonE7;
}

function without(
	moved: Partial<Record<Place, GeoPoint>>,
	place: Place,
): Partial<Record<Place, GeoPoint>> {
	const { [place]: _, ...rest } = moved;
	return rest;
}

// The state as the page shows it: the places moved here and not yet confirmed where they were
// put, without the runner's address and roadside of the place before
function withMoves(
	state: DemoState,
	moved: Partial<Record<Place, GeoPoint>>,
): DemoState {
	const places = state.riderPlaces;
	if (places === undefined || (moved.pickup ?? moved.dropoff) === undefined) {
		return state;
	}
	let shown: RiderPlaces = places;
	if (moved.pickup !== undefined) {
		const { pickupAddress, pickupRoadside, ...rest } = shown;
		shown = { ...rest, pickup: moved.pickup };
	}
	if (moved.dropoff !== undefined) {
		const { dropoffAddress, dropoffRoadside, ...rest } = shown;
		shown = { ...rest, dropoff: moved.dropoff };
	}
	return { ...state, riderPlaces: shown };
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
// let go), the route service, anomalies on the protocol, the connection to the runner; who is
// signed in here and how many people use the demo
function Header({
	connected,
	routing,
	anomalies,
	timeScale,
	nextTimeScale,
	timeScaleLimits,
	locked,
	crowd,
	you,
	presence,
	dark,
	onToggleDark,
	onTimeScale,
	onSignOut,
}: {
	connected: boolean;
	routing?: string;
	anomalies: number;
	timeScale: number;
	// A new time scale the runner applies at the next assignment round
	nextTimeScale?: NextTimeScale;
	// What the runner takes; none before its first snapshot
	timeScaleLimits?: Bounds;
	// Why the time scale cannot be changed now (several people use the demo), if it cannot
	locked?: string;
	// The crowd of riders besides the page's, if the runner has one
	crowd?: CrowdStats;
	// The name this page is signed in under
	you: string;
	presence?: Presence;
	dark: boolean;
	onToggleDark(): void;
	onTimeScale(timeScale: number): void;
	onSignOut(): Promise<void>;
}) {
	// A speed the runner keeps fixed (the coordinator cannot follow another) is no choice either
	const fixed =
		timeScaleLimits !== undefined &&
		timeScaleLimits.min === timeScaleLimits.max;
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
				{
					// The runner applies a new speed at the next assignment round, so the offers of
					// one round all count in the same simulated seconds; the slider shows the speed
					// asked for, and keeps its size whatever it shows
				}
				<label
					className="slider-field slider-field--header"
					title={
						locked ??
						(fixed
							? "The coordinator's timings cannot follow another speed here"
							: undefined)
					}
				>
					<span>
						Simulated time <strong>{value}× real time</strong>
					</span>
					<input
						type="range"
						min={timeScaleLimits?.min ?? value}
						max={timeScaleLimits?.max ?? value}
						value={value}
						disabled={!connected || locked !== undefined || fixed}
						onChange={(event) => setValue(Number(event.target.value))}
					/>
				</label>
				<span className="header-fact" title={routing}>
					Routes: {routeLabelOf(routing)}
				</span>
				{crowd !== undefined && (
					<span
						className="header-fact"
						title={`Besides the rider on this page, ${crowd.riders} riders ask for rides in the public zones, one after another. Of their ${crowd.requests} requests so far, ${crowd.assigned} got a taxi, ${crowd.completed} rides were completed, ${crowd.noOffers} found no taxi and ${crowd.otherEnds} ended otherwise.`}
					>
						{crowd.riders} riders · {crowd.completed} / {crowd.requests} rides
						done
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
				{presence !== undefined && (
					<span
						className={`header-fact${presence.shared ? " is-shared" : ""}`}
						title={
							presence.shared
								? `${presence.lockedReason ?? "Shared"}: no simulated riders, free taxis wait in their zones, and the speed and the settings everyone shares stay as they are. Each person sees only their own rides and steps.`
								: "Only you use the demo now: the simulated riders ask for rides, and the speed and the settings are yours to change."
						}
					>
						{presence.people === 1
							? "1 person online"
							: `${presence.people} people online`}
					</span>
				)}
				<span className="header-user">
					<span
						className="header-user__name"
						title="Your name for this session"
					>
						{you}
					</span>
					<button type="button" className="text-button" onClick={onSignOut}>
						Sign out
					</button>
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

// The route service in a word, for the header: "Self-hosted OSRM" and "FOSSGIS OSRM" are OSRM,
// "Mapbox Directions" is Mapbox; the whole name is in the tooltip
function routeLabelOf(routing: string | undefined): string {
	if (routing === undefined) {
		return "straight lines";
	}
	if (/osrm/i.test(routing)) {
		return "OSRM";
	}
	return /mapbox/i.test(routing) ? "Mapbox" : routing;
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
