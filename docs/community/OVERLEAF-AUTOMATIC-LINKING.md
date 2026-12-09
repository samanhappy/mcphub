# Coordinated Overleaf automatic linking — review candidate

The matching bridge branch is https://github.com/Estcool9/overleaf-mcp-quickstart/tree/fix/automatic-overleaf-linking. This is an opt-in, single-instance file-mode candidate; it is not a stable release or evidence of production account isolation.

The ordinary public signup setting is unchanged. The reserved technical namespace is restricted independently of that setting. The internal provisioning endpoint requires the exact socket peer, separate read-only 32-byte assertion key, timestamp and replay verification. It never resets an existing identity and does not accept a requested role. The browser handoff sends the restricted short-lived credential in a form POST, not a URL; normal OAuth consent and PKCE still apply.

Operator-only configuration: OVERLEAF_AUTO_PROVISION_ENABLED=1, PUBLIC_HUB_ORIGIN and OVERLEAF_BASE_URL (exact HTTPS root origins), OVERLEAF_PROVISION_PEER (exact private socket address), OVERLEAF_PROVISION_KEY_FILE (default /run/secrets/overleaf-provision.key). Configure and review the matching bridge independently. Deny external proxy access to the internal provisioning path. Keep the existing identity derivation and credential encryption keys across upgrades. Do not put keys, cookies, account identifiers or actual deployment settings in source.

Release gates: source typecheck, lint, focused unit tests, full authentication integration suite, two separately authorized synthetic upstream identities in an isolated deployment, exact resource/alternate transport and dashboard negative tests, existing-session and rollback checks, and two voluntary real-user acceptance tests. Verify the host's persistence and credential-binding paths with the actual pinned deployment version. Database and replica modes are not supported by this candidate. No production cutover is implied by merging the source.

Run the pure helper checks with `pnpm exec jest tests/services/overleafBoundary.test.ts --runInBand`. Full integration and build gates remain mandatory.
