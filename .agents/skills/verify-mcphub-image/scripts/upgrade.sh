#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 3 || ! $1 =~ ^(file|postgres)$ || $2 == -* || $3 == -* ]]; then
  echo "Usage: upgrade.sh file|postgres OLD_IMAGE NEW_IMAGE" >&2
  exit 2
fi
cd "$(dirname "$0")"
resolve() {
  docker image inspect -f '{{.Id}} {{json .RepoDigests}}' "$1" >&2 || return 1
  docker image inspect -f '{{.Id}}' "$1"
}
old=$(resolve "$2")
new=$(resolve "$3")
db=false
if [[ $1 == postgres ]]; then
  db=true
  setup_timeout=${MCPHUB_SETUP_TIMEOUT_SECONDS:-120}
  [[ $setup_timeout =~ ^[1-9][0-9]{0,4}$ ]] || {
    echo 'MCPHUB_SETUP_TIMEOUT_SECONDS must be an integer from 1 to 99999' >&2
    exit 2
  }
  pg=$(resolve pgvector/pgvector:pg16)
fi
prefix=mcphub-upgrade-$(openssl rand -hex 8)
containers=()
network=
volume=
cleanup() {
  local failed=0
  for id in "${containers[@]}"; do docker rm -fv "$id" >/dev/null || failed=1; done
  if [[ $volume ]]; then docker volume rm "$volume" >/dev/null || failed=1; fi
  if [[ $network ]]; then docker network rm "$network" >/dev/null || failed=1; fi
  if (( failed )); then echo "Cleanup failed for $prefix" >&2; exit 1; fi
  echo "Cleanup OK"
}
trap cleanup EXIT
network=$(docker network create --internal "$prefix")
volume=$(docker volume create "$prefix")
create() {
  id=$(docker create --pull never --network "$network" "$@")
  containers+=("$id")
}
start() { docker start "$id" >/dev/null; }
export ADMIN_PASSWORD JWT_SECRET MCPHUB_CREDENTIAL_ENCRYPTION_KEY POSTGRES_PASSWORD DB_URL
ADMIN_PASSWORD=$(openssl rand -hex 24)
JWT_SECRET=$(openssl rand -hex 32)
MCPHUB_CREDENTIAL_ENCRYPTION_KEY=$(openssl rand -base64 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
DB_URL="postgres://postgres:$POSTGRES_PASSWORD@postgres:5432/postgres"
common=(-v "$volume:/data" -e MCPHUB_SETTING_PATH=/data/settings.json -e ADMIN_PASSWORD
  -e JWT_SECRET -e MCPHUB_CREDENTIAL_ENCRYPTION_KEY -e USE_DB="$db")
fixtures=../../../../tests/docker/replicas
create --network-alias upstream -v "$volume:/data" --entrypoint node "$old" /tmp/upstream.mjs
docker cp "$fixtures/upstream.mjs" "$id:/tmp/upstream.mjs"
docker cp "$fixtures/settings.json" "$id:/data/settings.json"
start
setup() {
  echo "=== setup $1 ==="
  create "${common[@]}" -e DB_SYNCHRONIZE=true -e MCPHUB_REPLICA_MODE=false "$1" node dist/db/setup.js
  start
  local state deadline=$((SECONDS + setup_timeout))
  while true; do
    state=$(docker inspect --format '{{.State.Status}}:{{.State.ExitCode}}' "$id")
    case "$state" in
      exited:0) return 0 ;;
      running:*)
        if (( SECONDS >= deadline )); then break; fi
        sleep 1
        ;;
      *) echo "Database setup failed ($state)" >&2; exit 1 ;;
    esac
  done
  echo "Database setup timed out after ${setup_timeout}s" >&2
  exit 1
}
if $db; then
  create --network-alias postgres -e POSTGRES_PASSWORD "$pg"
  start
  for i in {1..30}; do
    if docker exec "$id" pg_isready -h localhost -U postgres >/dev/null; then break; fi
    sleep 1
  done
  docker exec "$id" pg_isready -h localhost -U postgres
  common+=(-e DB_URL)
  setup "$old"
fi
node_start() {
  create "${common[@]}" -e DB_SYNCHRONIZE=false -e MCPHUB_REPLICA_MODE="$db" -e MCPHUB_NODE_ID="$2" "$1"
  start
}
check() {
  echo "=== $2 ==="
  docker exec -i "$1" node --input-type=module - "$2" < upgrade.mjs
}
stop() { docker stop -t 15 "$1" >/dev/null; }
node_start "$old" a
a=$id
check "$a" seed
if $db; then
  setup "$new"
  node_start "$new" b
  b=$id
  check "$b" mixed
  check "$a" old-peer
fi
stop "$a"
node_start "$new" a
a=$id
if $db; then stop "$b"; fi
check "$a" upgrade
stop "$a"
node_start "$old" a
check "$id" rollback
stop "$id"
node_start "$new" a
check "$id" reupgrade
