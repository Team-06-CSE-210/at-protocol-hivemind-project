#!/usr/bin/env bash
# Deploys one commit of the deploy branch on the demo server, for CI (.github/workflows/ci.yml,
# job deploy) and by hand. Installed as /usr/local/bin/hivemind-deploy, outside the repository, so
# a commit cannot change how it deploys or rolls back; the CI key may run nothing else
# (deploy/_deploy.md, Continuous deployment).
#
#   hivemind-deploy <full commit hash>        (by hand, as root)
#   ssh root@<server> <full commit hash>      (CI: the key's forced command passes the hash)
#
# The commit must be on origin/$DEPLOY_BRANCH (default develop). The script checks it out, builds
# and restarts the containers, and waits until the PDS, the coordinator, the map and the demo
# runner answer. If a step fails or they do not answer, it deploys the previous commit again, so
# the checkout is back on the last good commit, and fails. Then it waits until the demo runner has
# set up its accounts and says so ("=== ready"); a runner that does not get there fails the deploy
# too, without a rollback: the services run, and another long start would not help.
set -euo pipefail

REPO="${HIVEMIND_REPO:-/opt/hivemind}"
BRANCH="${DEPLOY_BRANCH:-develop}"
LOG=/var/log/hivemind-deploy.log
HEALTH_TRIES=36 # times 5 s
# How long the demo runner may take to set up: logging in every account takes minutes at the
# larger sizes (HIVEMIND_READY_TRIES to change it)
READY_TRIES="${HIVEMIND_READY_TRIES:-180}" # times 5 s

# Keep going when CI disconnects mid-deploy; the log keeps the rest
trap '' HUP
exec > >(tee -p -a "$LOG") 2>&1

sha="${SSH_ORIGINAL_COMMAND:-${1:-}}"
if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
	echo "Usage: hivemind-deploy <full commit hash>"
	exit 2
fi

# One deploy at a time; a second one waits for the first
exec 9>/run/hivemind-deploy.lock
flock 9

echo "=== $(date -u +%FT%TZ) deploy $sha from $BRANCH"
cd "$REPO"
git fetch -q origin "$BRANCH"
if ! git merge-base --is-ancestor "$sha" "origin/$BRANCH"; then
	echo "Refused: $sha is not on origin/$BRANCH"
	exit 2
fi
previous="$(git rev-parse HEAD)"

host() { sed -n "s/^$1=//p" deploy/.env; }
PDS_HOST="$(host PDS_HOSTNAME)"
COORDINATOR_HOST="$(host COORDINATOR_HOSTNAME)"

# A service answers HTTP inside its own container, whatever the status: it is up and serving. Asked
# from inside, so the map needs no password and the runner none of its ports published
answers() {
	docker exec "hivemind-$1-1" node -e \
		'fetch(process.argv[1], { signal: AbortSignal.timeout(5000) }).catch(() => process.exit(1))' \
		"$2" >/dev/null 2>&1
}

# Check out a commit, build its images and restart what changed. Called in a condition, where set -e
# does not apply, so every step returns its failure itself
deploy_commit() {
	local commit="$1" from="$2"
	git -c advice.detachedHead=false checkout -q -f --detach "$commit" || return 1
	{ mkdir -p deploy/data/pds && chown 1000:1000 deploy/data/pds; } || return 1
	(cd deploy && docker compose build --quiet && docker compose up -d --remove-orphans) || return 1
	# The Caddyfile is mounted as one file: a checkout writes a new file, which the running
	# container does not see (it keeps the old one), so a change needs a new container
	if ! git diff --quiet "$from" "$commit" -- deploy/Caddyfile; then
		(cd deploy && docker compose up -d --no-deps --force-recreate caddy) || return 1
	fi
}

# The PDS and the coordinator answer through Caddy; the map and the runner answer in their
# containers. The coordinator has no health route: its own XRPC answer for an unknown method (501)
# shows it is up behind Caddy, where Caddy itself would answer 502 to 504, or 404 if misrouted.
# The runner is asked for / (404), never /events, which would start a ride
healthy() {
	local coordinator
	for _ in $(seq "$HEALTH_TRIES"); do
		coordinator="$(curl -s -o /dev/null -m 10 -w '%{http_code}' "https://$COORDINATOR_HOST/xrpc/_health" || true)"
		if curl -fsS -m 10 -o /dev/null "https://$PDS_HOST/xrpc/_health" &&
			[[ "$coordinator" =~ ^(2[0-9][0-9]|501)$ ]] &&
			answers view http://localhost:3000/ &&
			answers demo http://localhost:8787/; then
			return 0
		fi
		sleep 5
	done
	return 1
}

# The runner answers before its demo is set up; its /ready says 200 only once people can sign in
# (run_demo.ts). A commit from before that route answers 404: nothing to wait for
ready() {
	local status
	for _ in $(seq "$READY_TRIES"); do
		status="$(docker exec hivemind-demo-1 node -e \
			'fetch(process.argv[1], { signal: AbortSignal.timeout(5000) }).then((r) => console.log(r.status), () => console.log(0))' \
			http://localhost:8787/ready 2>/dev/null || true)"
		case "$status" in
		200) return 0 ;;
		404)
			echo "This commit's demo runner does not say when it is ready"
			return 0
			;;
		esac
		sleep 5
	done
	return 1
}

if deploy_commit "$sha" "$previous" && healthy; then
	docker image prune -f >/dev/null
	echo "=== deployed $sha; waiting for the demo runner to set up"
	if ready; then
		echo "=== ready $sha"
		exit 0
	fi
	echo "=== $sha is deployed, but the demo runner is not set up after $((READY_TRIES * 5 / 60)) minutes; not rolled back"
	(cd deploy && docker compose ps --format '{{.Service}} {{.Status}}') || true
	(cd deploy && docker compose logs --tail 20 demo) || true
	exit 1
fi

echo "=== $sha did not deploy or is not healthy; rolling back to $previous"
(cd deploy && docker compose ps --format '{{.Service}} {{.Status}}') || true
if deploy_commit "$previous" "$sha" && healthy; then
	echo "=== rolled back to $previous"
else
	echo "=== rollback to $previous is not healthy either; look at docker compose logs"
fi
exit 1
