#!/usr/bin/env bash
# Load test on a local PDS, as on the server: the PDS (with its PLC), the coordinator and the load
# driver (load_driver.ts, the demo runner's work with a crowd of riders) as three processes.
# Samples each process's CPU and memory every 5 s into cpu.csv, counts every call each process
# makes (fetch_meter.ts), and with LOAD_PROFILE=1 writes a CPU profile per process.
# Summarize one or more runs with load_summary.ts.
#
#   npm run build
#   HIVEMIND_ATTESTATION_KEY=$(node dist/scripts/generate_attestation_key.js 2>/dev/null) \
#     scripts/load/run_pds.sh <label> <taxis> <riders> <seconds> [pause seconds, default 30]
#
# LOAD_DEMO_PDS=1 puts the taxis and riders on a second PDS in a process of its own, as on a
# server with a demo PDS (ADR-019). LOAD_OWN_ROUTES=1 lets the taxis price every offer along the
# roads at once, as with a route service of the deployment's own (ADR-023). LOAD_CRUISE=1 lets the
# free taxis drive their rounds, as they do with the demo's page; without it they stand.
#
# Output in $LOAD_OUT/<label> (default dist/load/<label>). REPO and LOAD_DIST point it at another
# checkout and its build, to measure an earlier version with the same steps.
set -uo pipefail
LABEL=$1
TAXIS=$2
RIDERS=$3
RUN_SECONDS=$4
PAUSE=${5:-30}
REPO=${REPO:-$(cd "$(dirname "$0")/../.." && pwd)}
DIST=${LOAD_DIST:-$REPO/dist}
OUT=${LOAD_OUT:-$REPO/dist/load}/$LABEL
rm -rf "$OUT"
mkdir -p "$OUT/meter"
cd "$REPO" || exit 1

# The local PDS's coordinator account and the demo accounts; test values only
export HIVEMIND_ACCOUNT_PASSWORD=coordinator-password
export HIVEMIND_ATTESTATION_KEY=${HIVEMIND_ATTESTATION_KEY:?set HIVEMIND_ATTESTATION_KEY, see the top of this script}
export HIVEMIND_DEMO_PASSWORD=demo-password
export FETCH_METER_DIR=$OUT/meter
METER=(--import "$DIST/scripts/load/fetch_meter.js")
profile() {
	if [ "${LOAD_PROFILE:-0}" = 1 ]; then
		echo "--cpu-prof --cpu-prof-dir=$OUT/profile-$1"
	fi
}

# The coordinator polls as often as on the server, where it is not on the same machine as the PDS
# (only where it cannot follow a space by push: runtime_config.ts)
# LOAD_TASKS sets the coordinator's task settings for a run, as JSON ('{"candidatesPerTask": 10}')
DEMO_PDS=${LOAD_DEMO_PDS:-0}
MORE_FIREHOSES="[]"
if [ "$DEMO_PDS" = 1 ]; then
	MORE_FIREHOSES='["ws://localhost:2584"]'
fi
cat >"$OUT/coordinator.json" <<EOF
{ "runtime": { "spacePollIntervalMs": 2000, "moreFirehoseUrls": $MORE_FIREHOSES }, "tasks": ${LOAD_TASKS:-{\}} }
EOF

# 1. The PDS and the coordinator, each once it is ready
# shellcheck disable=SC2046
FETCH_METER_ROLE=pds node "${METER[@]}" $(profile pds) "$DIST/core/hivemind_pds/start_local.js" >"$OUT/pds.log" 2>&1 &
PDS=$!
for _ in $(seq 120); do grep -q "Next:" "$OUT/pds.log" && break; sleep 1; done
DRIVER_FLAGS=()
if [ "$DEMO_PDS" = 1 ]; then
	# shellcheck disable=SC2046
	FETCH_METER_ROLE=demopds node "${METER[@]}" $(profile demopds) "$DIST/core/hivemind_pds/start_local.js" --demo-pds-only >"$OUT/demo-pds.log" 2>&1 &
	DEMOPDS=$!
	for _ in $(seq 120); do grep -q "Next:" "$OUT/demo-pds.log" && break; sleep 1; done
	DRIVER_FLAGS=(--demo-pds)
fi
if [ "${LOAD_OWN_ROUTES:-0}" = 1 ]; then
	DRIVER_FLAGS+=(--own-routes)
fi
if [ "${LOAD_CRUISE:-0}" = 1 ]; then
	DRIVER_FLAGS+=(--cruise)
fi
# shellcheck disable=SC2046
FETCH_METER_ROLE=coordinator node "${METER[@]}" $(profile coordinator) "$DIST/core/coordinator/main.js" --local --config "$OUT/coordinator.json" >"$OUT/coordinator.log" 2>&1 &
COORDINATOR=$!
for _ in $(seq 120); do grep -q "listening" "$OUT/coordinator.log" && break; sleep 1; done

# 2. The driver: sets up the taxis and riders, runs for the seconds given, writes result.json
# shellcheck disable=SC2046
FETCH_METER_ROLE=demo node "${METER[@]}" $(profile demo) "$DIST/scripts/load/load_driver.js" \
	--network local "${DRIVER_FLAGS[@]}" --taxis "$TAXIS" --riders "$RIDERS" --seconds "$RUN_SECONDS" --think "$PAUSE" \
	--label "$LABEL" --out "$OUT/result.json" >"$OUT/demo.log" 2>"$OUT/demo.err" &
DRIVER=$!

# 3. CPU (cores in use) and resident memory of each process every 5 s, from /proc
sample() {
	local ticks_per_second last_time now pid role
	ticks_per_second=$(getconf CLK_TCK)
	declare -A last_ticks
	echo "t,role,cores,rss_mb" >"$OUT/cpu.csv"
	local started
	started=$(date +%s.%N)
	last_time=$started
	while kill -0 "$DRIVER" 2>/dev/null; do
		sleep 5
		now=$(date +%s.%N)
		for entry in "pds:$PDS" "demopds:${DEMOPDS:-}" "coordinator:$COORDINATOR" "demo:$DRIVER"; do
			role=${entry%%:*}
			pid=${entry#*:}
			[ -n "$pid" ] && [ -r "/proc/$pid/stat" ] || continue
			# Fields after the command name: utime and stime are the 12th and 13th, rss the 22nd
			read -r ticks rss < <(sed 's/^.*) //' "/proc/$pid/stat" | awk '{print $12 + $13, $22}')
			if [ -n "${last_ticks[$role]:-}" ]; then
				awk -v t="$now" -v s="$started" -v l="$last_time" -v d="$((ticks - last_ticks[$role]))" \
					-v hz="$ticks_per_second" -v rss="$rss" -v role="$role" -v page="$(getconf PAGESIZE)" \
					'BEGIN { printf "%.0f,%s,%.3f,%.0f\n", t - s, role, d / hz / (t - l), rss * page / 1e6 }' >>"$OUT/cpu.csv"
			fi
			last_ticks[$role]=$ticks
		done
		last_time=$now
	done
}
sample &
SAMPLER=$!

wait "$DRIVER"
echo "driver exit $?"
wait "$SAMPLER" 2>/dev/null
# Asked to stop, a process writes its CPU profile, which takes a while after a long run; stopped
# for good after 60 s
stop() {
	kill -INT "$1" 2>/dev/null
	for _ in $(seq 60); do kill -0 "$1" 2>/dev/null || return; sleep 1; done
	kill "$1" 2>/dev/null
}
stop "$COORDINATOR"
[ -n "${DEMOPDS:-}" ] && stop "$DEMOPDS"
stop "$PDS"
echo "results in $OUT"
