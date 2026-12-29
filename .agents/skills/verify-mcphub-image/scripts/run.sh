#!/usr/bin/env bash
set -euo pipefail
pull=always
if [[ ${1:-} == --local ]]; then
  pull=never
  shift
fi
image=${1:-samanhappy/mcphub:edge}
[[ $# -le 1 && $image != -* ]] || { echo "Usage: run.sh [--local] [IMAGE]" >&2; exit 2; }
export ADMIN_PASSWORD
ADMIN_PASSWORD=$(openssl rand -hex 24)
id=$(docker create --pull="$pull" --network none -e ADMIN_PASSWORD "$image")
trap 'docker rm -fv "$id" >/dev/null || { echo "Cleanup failed: $id" >&2; exit 1; }' EXIT
unset ADMIN_PASSWORD
docker image inspect "$(docker inspect -f '{{.Image}}' "$id")" -f '{{.Id}} {{json .RepoDigests}}'
for phase in start restart; do
  echo "=== $phase ==="
  docker "$phase" "$id" >/dev/null
  docker exec -i "$id" node --input-type=module - "$phase" < "$(dirname "$0")/probe.mjs"
done
if docker logs "$id" 2>&1 | grep 'ENOENT.*mcp_settings.json' >/dev/null; then
  echo 'Warning: settings file missing during initialization'
fi
