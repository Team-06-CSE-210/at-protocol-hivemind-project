// The demo's fixed intervals and the simulation's speed: a wait set for the fleet's own time
// scale (taxi_fleet.json timeScale) lasts, in real time, the time scale now divided by the fleet's
// times as long. At twice the fleet's speed a 30 s interval becomes 60 s, so the load the waits
// put on the network does not grow with the speed of the simulation.
// Used by: demo_network.ts (the taxis' status reports)

export function scaledIntervalMs(
	intervalMs: number,
	timeScale: number,
	fleetTimeScale: number,
): number {
	return intervalMs * (timeScale / fleetTimeScale);
}
