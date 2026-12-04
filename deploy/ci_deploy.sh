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
# runner answer. If they do not, it deploys the previous commit again and fails.
set -euo pipefail

REPO="${HIVEMIND_REPO:-/opt/hivemind}"
BRANCH="${DEPLOY_BRANCH:-develop}"
LOG=/var/log/hivemind-deploy.log
HEALTH_TRIES=36 # times 5 s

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

running() { [ "$(docker inspect -f '{{.State.Running}}' "hivemind-$1-1" 2>/dev/null)" = true ]; }

# Check out a commit, build its images and restart what changed
deploy_commit() {
	local commit="$1" from="$2"
	git -c advice.detachedHead=false checkout -q -f --detach "$commit"
	mkdir -p deploy/data/pds && chown 1000:1000 deploy/data/pds
	(cd deploy && docker compose build --quiet && docker compose up -d --remove-orphans)
	# The Caddyfile is mounted, so a change needs a reload rather than a new container
	if ! git diff --quiet "$from" "$commit" -- deploy/Caddyfile; then
		(cd deploy && docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile)
	fi
}

# The PDS and the coordinator answer through Caddy, the map and the runner run
healthy() {
	local coordinator
	for _ in $(seq "$HEALTH_TRIES"); do
		coordinator="$(curl -s -o /dev/null -m 10 -w '%{http_code}' "https://$COORDINATOR_HOST/xrpc/_health" || true)"
		if curl -fsS -m 10 -o /dev/null "https://$PDS_HOST/xrpc/_health" &&
			running coordinator && [[ ! "$coordinator" =~ ^(000|502|503|504)$ ]] &&
			running view && running demo; then
			return 0
		fi
		sleep 5
	done
	return 1
}

deploy_commit "$sha" "$previous"
if healthy; then
	docker image prune -f >/dev/null
	echo "=== deployed $sha"
	exit 0
fi

echo "=== $sha is not healthy; rolling back to $previous"
(cd deploy && docker compose ps --format '{{.Service}} {{.Status}}')
deploy_commit "$previous" "$sha"
if healthy; then
	echo "=== rolled back to $previous"
else
	echo "=== rollback to $previous is not healthy either; look at docker compose logs"
fi
exit 1
