#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

image='casbin/casdoor:v4.32.0@sha256:f88e2e1343b3bcd8c5cf77107b400ab0dc77abd0e3e1ad3b2f0ad505df440bdd'
fixture_dir=$(mktemp -d)
container=''
cleanup() {
  if [[ -n "$container" ]]; then docker stop "$container" >/dev/null || true; fi
  rm -rf "$fixture_dir"
}
trap cleanup EXIT

export MCPHUB_EE_CASDOOR_SECRET=$(openssl rand -hex 24)
export MCPHUB_EE_CASDOOR_PASSWORD=$(openssl rand -hex 16)
node tests/features/fixtures/casdoor-seed.mjs "$fixture_dir"
container=$(docker run --rm --detach --publish 127.0.0.1::8000 \
  --env driverName=sqlite --env 'dataSourceName=file:/tmp/casdoor.db?cache=shared' \
  --env initAdminPassword="$(openssl rand -hex 24)" --env runmode=prod \
  --mount "type=bind,source=$fixture_dir/init_data.json,target=/init_data.json,readonly" \
  "$image")
export MCPHUB_EE_CASDOOR_URL="http://$(docker port "$container" 8000/tcp)"
for attempt in {1..60}; do
  if curl --noproxy '*' -fsS "$MCPHUB_EE_CASDOOR_URL/.well-known/openid-configuration" >/dev/null 2>&1; then
    pnpm exec jest tests/features/identity-federation.test.ts tests/features/casdoor-rfc8693-federation.test.ts --runInBand --silent
    exit
  fi
  sleep 1
done
printf '%s\n' 'Casdoor did not become ready.' >&2
exit 1
