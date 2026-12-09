#!/usr/bin/env bash
# The switch between the public PLC directory (plc.directory) and the deployment's own (ADR-025;
# _deploy.md, A PLC directory of our own). It sets the directory's address where the PDS reads it
# (PDS_DID_PLC_URL in pds.env, and in demo-pds.env if there is one) and where the coordinator and
# the demo runner read it ("plcUrl" in hivemind.json), then starts those services again.
#
#   ./use_plc.sh own      new identities are registered at the own directory, in any number
#   ./use_plc.sh public   back to plc.directory, with its limits
#   ./use_plc.sh status   which directory is in use, and how many identities the own one holds
#
# Either way the accounts made on plc.directory stay valid: the own directory asks it about them.
# Accounts made on the own directory exist only there: with the public one in use they cannot be
# used, and work again after "own".
set -euo pipefail
cd "$(dirname "$0")"

OWN_URL=http://plc:2582
PUBLIC_URL=https://plc.directory

# The identities the own directory holds; nothing if it is not running
own_count() {
	docker compose exec -T plc node -e '
		const { DatabaseSync } = require("node:sqlite");
		const database = new DatabaseSync("/plc/plc.sqlite", { readOnly: true });
		console.log(database.prepare("SELECT COUNT(DISTINCT did) AS dids FROM operations").get().dids);
	' 2>/dev/null || true
}

status() {
	echo "PDS (pds.env):                $(grep '^PDS_DID_PLC_URL=' pds.env | cut -d= -f2- || true)"
	echo "Coordinator (hivemind.json):  $(grep -o '"plcUrl"[[:space:]]*:[[:space:]]*"[^"]*"' hivemind.json | sed -E 's/.*"([^"]*)"$/\1/' || true)"
	local count
	count=$(own_count)
	echo "Own directory:                ${count:-not running} identities registered there"
}

# Write the address into the settings files
point_at() {
	local url=$1 file
	if ! grep -q '"plcUrl"' hivemind.json; then
		echo 'hivemind.json has no "plcUrl": add "plcUrl": "https://plc.directory" to its "identity" section, then run this again' >&2
		exit 1
	fi
	for file in pds.env demo-pds.env; do
		[ -f "$file" ] || continue
		if grep -q '^PDS_DID_PLC_URL=' "$file"; then
			sed -i "s#^PDS_DID_PLC_URL=.*#PDS_DID_PLC_URL=$url#" "$file"
		else
			echo "PDS_DID_PLC_URL=$url" >>"$file"
		fi
	done
	sed -i -E "s#(\"plcUrl\"[[:space:]]*:[[:space:]]*\")[^\"]*\"#\1$url\"#" hivemind.json
}

# Start what reads the address again; the demo's own PDS only where it runs
restart() {
	local services="pds coordinator demo"
	if docker compose ps --services 2>/dev/null | grep -qx demo-pds; then
		services="pds demo-pds coordinator demo"
	fi
	# shellcheck disable=SC2086
	docker compose up -d --force-recreate $services
}

case "${1:-}" in
own)
	docker compose up -d plc
	for _ in $(seq 30); do
		if docker compose exec -T plc node -e 'fetch("http://localhost:2582/_health").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' 2>/dev/null; then
			healthy=1
			break
		fi
		sleep 1
	done
	if [ "${healthy:-0}" != 1 ]; then
		echo "The own PLC directory does not answer (docker compose logs plc): nothing was changed" >&2
		exit 1
	fi
	point_at "$OWN_URL"
	restart
	echo "New identities are now registered at the deployment's own PLC directory."
	status
	;;
public)
	count=$(own_count)
	point_at "$PUBLIC_URL"
	restart
	echo "New identities are now registered at plc.directory again, within its limits."
	if [ -n "$count" ] && [ "$count" != 0 ]; then
		echo "$count identities exist only at the own directory: their accounts cannot be used until './use_plc.sh own'."
		echo "Keep the demo at a size whose accounts were made on plc.directory (HIVEMIND_DEMO_TAXIS, HIVEMIND_DEMO_CROWD in demo.env)."
	fi
	status
	;;
status)
	status
	;;
*)
	sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
	exit 1
	;;
esac
