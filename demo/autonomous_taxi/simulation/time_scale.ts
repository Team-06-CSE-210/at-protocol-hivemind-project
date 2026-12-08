// The demo's fixed intervals and the simulation's speed. A wait is set in real time at the fleet's
// own speed (taxi_fleet.json timeScale, 10x), and keeps its simulated length at any other: at a
// speed of timeScale it lasts fleetTimeScale / timeScale as long in real time. A 30 s wait at 10x
// (300 simulated seconds) lasts 300 s at 1x and 15 s at 20x. The coordinator's rounds and answer
// windows follow the same way (timingPercent, ADR-020), so the whole demo only runs faster or
// slower; the load on the network grows with the speed (DemoConfig.limits caps it at 20x).
// Used by: demo_network.ts (the taxis' status reports), simulation/taxi_behavior.ts (the look at
// whether a cruising taxi is still in its zones), crowd.ts (the crowd riders' pauses), run_demo.ts
// (the coordinator's timings)

export function scaledIntervalMs(
	intervalMs: number,
	timeScale: number,
	fleetTimeScale: number,
): number {
	return (intervalMs * fleetTimeScale) / timeScale;
}

// The coordinator's network timings for a speed, in percent of its configured ones
// (com.hivemind-network.coordinator.setTimingScale, ADR-020): 1,000 at 1x, 100 at the fleet's
// speed, 50 at 20x
export function timingPercent(
	timeScale: number,
	fleetTimeScale: number,
): number {
	return Math.round((100 * fleetTimeScale) / timeScale);
}
