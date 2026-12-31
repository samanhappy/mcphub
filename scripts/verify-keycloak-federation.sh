#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

image='quay.io/keycloak/keycloak:26.2.5@sha256:4883630ef9db14031cde3e60700c9a9a8eaf1b5c24db1589d6a2d43de38ba2a9'
fixture_dir=$(mktemp -d)
container=''
cleanup() {
  if [[ -n "$container" ]]; then docker stop "$container" >/dev/null 2>&1 || true; fi
  rm -rf "$fixture_dir"
}
trap cleanup EXIT

export MCPHUB_EE_KC_SECRET=$(openssl rand -hex 24)
export MCPHUB_EE_KC_PASSWORD=$(openssl rand -hex 16)
export MCPHUB_EE_KC_ADMIN_USER="admin"
export MCPHUB_EE_KC_ADMIN_PASS=$(openssl rand -hex 16)

node tests/features/fixtures/keycloak-seed.mjs "$fixture_dir"
container=$(docker run --rm --detach --publish 127.0.0.1::8080 \
  --env "KC_BOOTSTRAP_ADMIN_USERNAME=$MCPHUB_EE_KC_ADMIN_USER" \
  --env "KC_BOOTSTRAP_ADMIN_PASSWORD=$MCPHUB_EE_KC_ADMIN_PASS" \
  --mount "type=bind,source=$fixture_dir,target=/opt/keycloak/data/import,readonly" \
  "$image" start-dev --import-realm)
export MCPHUB_EE_KC_URL="http://$(docker port "$container" 8080/tcp)"

for attempt in {1..90}; do
  if curl --noproxy '*' -fsS "$MCPHUB_EE_KC_URL/realms/mcphub-test/.well-known/openid-configuration" >/dev/null 2>&1; then
    pnpm exec jest tests/features/keycloak-federation.test.ts --runInBand --silent
    exit
  fi
  sleep 1
done
printf '%s\n' 'Keycloak did not become ready.' >&2
exit 1
