#!/usr/bin/env bash
# Prepares the road data of the deployment's own route service (docker-compose.yml, service osrm;
# deploy/_deploy.md, Routes of our own; ADR-023): downloads an OpenStreetMap extract and turns it
# into OSRM's files in deploy/data/osrm, with the car profile and the MLD algorithm, as OSRM's
# README does (https://github.com/Project-OSRM/osrm-backend#using-docker). Needs Docker and curl.
#
#   deploy/prepare_osrm.sh [URL of an .osm.pbf extract]
#
# The default extract is San Diego County, the area of the demo's zones (about 90 MB; the files
# made from it take a few hundred MB, and a minute or two). Run it again for newer map data: the
# files are built beside the ones in use and swapped in at the end, and the service reads them
# when it is next created (docker compose up -d --force-recreate osrm).
set -euo pipefail
cd "$(dirname "$0")"

# The image the osrm service runs, so the files fit it: OSRM_IMAGE from the environment, else from
# deploy/.env as docker compose reads it, else OSRM's own
if [[ -z "${OSRM_IMAGE:-}" && -f .env ]]; then
	OSRM_IMAGE="$(sed -n 's/^OSRM_IMAGE=//p' .env | tail -n 1)"
fi
IMAGE="${OSRM_IMAGE:-ghcr.io/project-osrm/osrm-backend}"
EXTRACT_URL="${1:-${OSRM_EXTRACT_URL:-https://download.openstreetmap.fr/extracts/north-america/us-west/california/san_diego-latest.osm.pbf}}"
DATA=data/osrm
BUILD=data/osrm-build

rm -rf "$BUILD"
mkdir -p "$BUILD"
echo "Downloading $EXTRACT_URL"
curl -fL --retry 3 -o "$BUILD/region.osm.pbf" "$EXTRACT_URL"

# One of OSRM's tools on the build folder, as the user who runs this script, so the files are theirs
osrm() {
	docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/$BUILD:/data" "$IMAGE" "$@"
}
osrm osrm-extract -p /opt/car.lua /data/region.osm.pbf
osrm osrm-partition /data/region.osrm
osrm osrm-customize /data/region.osrm
rm "$BUILD/region.osm.pbf"

# The new files take the place of the old ones only now that all of them are there
rm -rf "$DATA-old"
if [[ -d "$DATA" ]]; then
	mv "$DATA" "$DATA-old"
fi
mv "$BUILD" "$DATA"
rm -rf "$DATA-old"
echo "Road data ready in deploy/$DATA ($(du -sh "$DATA" | cut -f1))"
