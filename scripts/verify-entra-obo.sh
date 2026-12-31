#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

# Staging/disposable-tenant verification helper for Microsoft Entra ID v2.0 OBO.
# Requires a non-production test tenant; never prints raw secrets or access tokens.
: "${MCPHUB_EE_ENTRA_TENANT_ID:?Set MCPHUB_EE_ENTRA_TENANT_ID (test tenant GUID)}"
: "${MCPHUB_EE_ENTRA_CLIENT_ID:?Set MCPHUB_EE_ENTRA_CLIENT_ID (MCPHub app client ID)}"
: "${MCPHUB_EE_FED_ENTRA_SECRET:?Set MCPHUB_EE_FED_ENTRA_SECRET (MCPHub app client secret)}"
: "${MCPHUB_EE_ENTRA_INBOUND_TOKEN:?Set MCPHUB_EE_ENTRA_INBOUND_TOKEN (user Token B for MCPHub)}"
: "${MCPHUB_EE_ENTRA_TARGET_SCOPE:?Set MCPHUB_EE_ENTRA_TARGET_SCOPE (e.g. api://<downstream>/Tools.Read)}"
: "${MCPHUB_EE_ENTRA_TARGET_AUDIENCE:?Set MCPHUB_EE_ENTRA_TARGET_AUDIENCE (downstream app ID or URI)}"

issuer="https://login.microsoftonline.com/${MCPHUB_EE_ENTRA_TENANT_ID}/v2.0"
discovery_url="${issuer}/.well-known/openid-configuration"

echo "Checking Entra ID v2.0 OIDC discovery for tenant ${MCPHUB_EE_ENTRA_TENANT_ID}..."
discovery_json=$(curl -fsS "$discovery_url")
token_endpoint=$(node -e "const d = JSON.parse(process.argv[1]); console.log(d.token_endpoint || '');" "$discovery_json")
jwks_uri=$(node -e "const d = JSON.parse(process.argv[1]); console.log(d.jwks_uri || '');" "$discovery_json")

if [[ -z "$token_endpoint" || -z "$jwks_uri" ]]; then
  echo "Discovery missing token_endpoint or jwks_uri" >&2
  exit 1
fi

echo "Performing OBO exchange against ${token_endpoint}..."
response=$(curl -sS -w '\n%{http_code}' -X POST "$token_endpoint" \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  --data-urlencode 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer' \
  --data-urlencode 'requested_token_use=on_behalf_of' \
  --data-urlencode "client_id=${MCPHUB_EE_ENTRA_CLIENT_ID}" \
  --data-urlencode "client_secret=${MCPHUB_EE_FED_ENTRA_SECRET}" \
  --data-urlencode "assertion=${MCPHUB_EE_ENTRA_INBOUND_TOKEN}" \
  --data-urlencode "scope=${MCPHUB_EE_ENTRA_TARGET_SCOPE}")

http_code=$(echo "$response" | tail -n1)
body=$(echo "$response" | sed '$d')

if [[ "$http_code" != "200" ]]; then
  node -e "const b = JSON.parse(process.argv[1]); console.error('OBO failed:', b.error, b.error_codes || []);" "$body"
  exit 1
fi

node -e '
const decode = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
const inbound = decode(process.env.MCPHUB_EE_ENTRA_INBOUND_TOKEN);
const body = JSON.parse(process.argv[1]);
const downstream = decode(body.access_token);
const summary = {
  oidMatches: inbound.oid === downstream.oid,
  tidMatches: inbound.tid === downstream.tid,
  subDiffersPairwise: inbound.sub !== downstream.sub,
  downstreamVer: downstream.ver,
  downstreamAud: downstream.aud,
  downstreamAzp: downstream.azp,
  downstreamScp: downstream.scp,
  hasActClaim: downstream.act !== undefined,
  downstreamExpClampedNeeded: downstream.exp > inbound.exp,
};
console.log(JSON.stringify(summary, null, 2));
if (!summary.oidMatches || !summary.tidMatches || summary.downstreamVer !== "2.0") {
  process.exit(1);
}
if (summary.downstreamAud !== process.env.MCPHUB_EE_ENTRA_TARGET_AUDIENCE) {
  console.error("Audience mismatch:", summary.downstreamAud);
  process.exit(1);
}
' "$body"
echo "Entra ID v2.0 OBO staging verification passed."
