# Engineering Lessons

Canonical Flywheel ledger for this repository. Update an existing incident when new evidence appears; do not create duplicate entries for the same root cause and original attempt.

## MCPHUB-OAUTH-2026-12-05-001 - Hostless bearer validation crashed resource audience resolution

- **Date:** 2026-12-05
- **Original task:** MCPHub OAuth resource-audience binding, PR #1667
- **Original failing revision:** `9acefaf8296b1aeec89f4eccfc3f26e2e2b488ea`
- **Corrective revision:** `2590682029010032003f246a5e4bbfc7bdab7c7b`
- **Current recorded integration HEAD:** `33c61eb023c5644d5cf5a2f638199bf7742b8877`
- **Cause status:** OBSERVED
- **Observed failure:** CI `test (22.x)` failed in `tests/integration/bearer-key-expiry.test.ts` and `tests/middlewares/userContext.test.ts` with `TypeError: Invalid URL` from `getPublicResourceUrl` at `src/utils/protectedResource.ts:25`.
- **Confirmed cause:** For requests without a resolvable host, `getPublicInstallBaseUrl` returned `undefined`; `getPublicResourceUrl` passed that value to `new URL(...)`. The exception escaped bearer validation and caused request handling to fail.
- **Corrective action:** Commit `2590682029010032003f246a5e4bbfc7bdab7c7b` adds a fallback to `getDefaultInstallBaseUrl()` in `getPublicResourceUrl` only. Existing metadata-handler `undefined` semantics are preserved.
- **Prevention rule:** Any request-derived public resource/audience URL used in authentication must be resolved through a well-formed configured instance fallback when host metadata is absent. Authentication must fail closed on an audience mismatch, not throw while constructing the expected audience.
- **Regression check:** `tests/utils/protectedResource.test.ts` covers the missing-host fallback. Mission evidence records the focused protected-resource regression sweep as 8 suites / 112 tests passed; backend build and TypeScript check passed, touched-file ESLint and Prettier checks were clean.
- **CI / release status:** CI for the new fork head remains `action_required` pending upstream maintainer approval. Local checks do not replace that CI result. No staging or production deployment was performed.
- **Acceptance caveat:** This is a captured, locally verified prevention lesson; it is not a claim of independent QA acceptance, upstream merge, or production completion.
- **Flywheel disposition:** `LOCAL_ONLY` - project-specific URL-resolution defect; no global hook or deterministic cross-project rule is justified by this incident alone.


## MCPHUB-OAUTH-2026-12-07-001 - OAuth resource audience scope and validation gaps

- **Date:** 2026-12-07
- **Original task:** MCPHub OAuth resource-audience binding, existing PR #1667
- **Reviewed revision:** `cc904749fb44116e3927bdbcdd25f0fe80e177da`
- **Corrective revision:** `7cb578605e3c52e35ff16209a51ba2c4d8aa7e27`
- **Cause status:** OBSERVED
- **Observed findings:** (1) session audience reuse was applied to stateless MCP requests as well as legacy SSE follow-ups; (2) OAuth resource checks accepted relative or fragment-bearing values; (3) refresh tokens without a stored audience were still rotated.
- **Corrective action:** session-resource reuse is an explicit opt-in used only by `handleSseMessage`; one RFC 8707 validator is shared by GET authorize, consent POST and continuation validation; refresh-token lookup fails closed when the stored audience is absent or invalid.
- **Prevention rule:** derive the expected audience from the current protected endpoint by default. Reuse a session audience only in the legacy SSE message handler. Validate resource identifiers before consent and require a bound audience before refresh rotation.
- **Regression coverage:** `src/services/sseService.test.ts`, `tests/integration/sse-service-real-client.test.ts`, both OAuth controller suites, `tests/services/oauthServerClientAuth.test.ts`, and `tests/utils/resourceUri.test.ts`.
- **Verification:** 13 focused OAuth/SSE suites passed after rebase; 3 PostgreSQL-only cases skipped. TypeScript, backend build, ESLint, Prettier and `git diff --check` passed. Mutation checks confirmed the new regressions fail when the corresponding guards are removed.
- **CI / release status:** PR #1667 remains open. GitHub reports mergeable=true, but no current workflow run was returned for the candidate head. No staging or production deployment was performed.
- **Acceptance caveat:** local tests are not independent QA, CI, upstream merge, or production acceptance.
- **Flywheel disposition:** `LOCAL_ONLY` - three OAuth-specific resource-audience defects; no global hook or deterministic cross-project rule is justified by this incident alone.
