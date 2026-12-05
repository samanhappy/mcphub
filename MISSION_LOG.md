# Mission log — MCPHub OAuth resource binding (PR #1667)

Repo `n0namer/mcphub` (fork) → upstream `samanhappy/mcphub`, PR #1667,
branch `fix/oauth-resource-token-binding`.

## 2026-12-05

### 09:00–09:10 — Reconcile

- Local checkout clean at `9acefaf8`; remotes: `fork` = n0namer/mcphub,
  `origin` = samanhappy/mcphub.
- PR #1667 is on **upstream** `samanhappy/mcphub`, not on the fork
  (`gh pr view 1667 --repo n0namer/mcphub` → not found). Read via upstream.
- PR state: OPEN, MERGEABLE, `mergeStateStatus` UNSTABLE.
- Review: one `chatgpt-codex-connector[bot]` review on `9acefaf8`, two findings:
  - P1 (comment 4809720955, `src/services/sseService.ts:688`) — legacy SSE
    POST follow-up derives its audience from `/messages`, so a valid token 401s.
  - P2 (comment 4809720958, `src/utils/oauthBearer.ts:49`) — resource-less
    authorization mints a token no MCP route accepts.
- CI for `9acefaf8`: `CI/CD Pipeline` = failure, job `test (22.x)` failed.

### 09:10–09:16 — Implement

- P1: `SessionContext.resourceUri`; `handleSseConnection` stores
  `getPublicResourceUrl(req, systemConfig)`; new
  `resolveExpectedResourceForRequest()` used by all three OAuth branches of
  `validateBearerAuth`. Static bearer-key path untouched.
- P2: `getAuthorize` rejects missing/empty `resource` after client +
  `redirect_uri` validation with `invalid_request` (state + iss preserved),
  before login/consent/code. `postAuthorize` gets a defensive guard.
- Tests: real SSE GET→POST exchange, SSE unit regression, GET and POST
  resource-less authorization regressions; existing tests updated for the
  now-mandatory resource (`user-offboarding`, consent matrix, controller shells).

### 09:16 — CI failure on `9acefaf8` root-caused

`test (22.x)` real failures:

```
FAIL tests/integration/bearer-key-expiry.test.ts
TypeError: Invalid URL
  at getPublicResourceUrl (src/utils/protectedResource.ts:25:22)
  at validateBearerAuth (src/services/sseService.ts:688:27)
FAIL tests/middlewares/userContext.test.ts   (same, expect 401 / 0 calls)
```

`getPublicInstallBaseUrl` returned `undefined` for a request with no host, and
`getPublicResourceUrl` did `new URL(undefined!)`. Fixed by falling back to
`getDefaultInstallBaseUrl()` in `getPublicResourceUrl` only; the metadata
handler's existing `undefined` semantics are preserved. Regression added in
`tests/utils/protectedResource.test.ts`.

### Commits pushed

- `77f0c96e` — P1 + P2 fixes, regressions, affected-test updates.
- `25906820` — audience resolution no longer throws without a host.
- Fork head now `2590682029010032003f246a5e4bbfc7bdab7c7b`; PR head matches.

### Verification (actual commands and results)

```
pnpm exec jest src/services/sseService.test.ts tests/controllers/oauthServerController.test.ts \
  tests/utils/oauthBearer.test.ts --runInBand --silent        → 3 suites, 67 tests passed
pnpm exec jest tests/integration/oauth-consent-memory.test.ts --runInBand --silent
                                                              → 1 suite, 16 tests passed
pnpm exec jest tests/integration/user-offboarding.test.ts \
  tests/integration/oauth-approval-persistence.test.ts --runInBand --silent
                                                              → 2 suites, 14 passed, 3 skipped
pnpm exec jest <oauth/sse/routes/controllers sweep + sse real client> --runInBand --silent
                                                              → 24 suites, 306 passed, 25 skipped
pnpm exec jest tests/utils/protectedResource.test.ts ... (8 focused suites)
                                                              → 8 suites, 112 tests passed
pnpm backend:build                                            → exit 0
pnpm exec tsc --noEmit -p tsconfig.json                       → exit 0
pnpm exec eslint <8 touched files>                            → exit 0, no output
pnpm exec prettier --check <touched files>                    → clean
```

Mutation checks (fix reverted → test must fail, then restored):

- `sseService.ts: return sessionResourceUri || ...` → `return getPublicResourceUrl(...)`:
  real-client SSE test **fails**.
- `oauthServerController.ts` resource guard removed: shell + consent-memory
  tests **fail** (2/26).

### CI

- `9acefaf8` → failure (the `Invalid URL` crash, now fixed).
- `77f0c96e` → `action_required`.
- `25906820` → `action_required`
  (https://github.com/samanhappy/mcphub/actions/runs/47503123205).

**Blocker:** GitHub does not run workflows for this fork owner's pushes until
a maintainer approves the run, so CI results for the new head cannot be
observed from this environment. Local equivalent of the failing job's two
suites is green.

### Left alone / not done

- `pnpm exec jest tests/integration tests/controllers tests/middlewares src/services`
  shows unrelated failures in `src/services/fileStaging/**` and
  `tests/controllers/fileStagingController.test.ts`: Windows cannot create
  symlinks (`EPERM: operation not permitted, symlink ...`). Environment-only;
  none of those files are touched by this branch.
  `tests/integration/user-group-storage.test.ts` passes in isolation.
- No staging deployment performed and no production system touched.

### Open items (blocked, need authorization or external state)

1. Merge of PR #1667 is upstream maintainer action; not claimable here.
2. CI observation for the new head requires maintainer approval of the run.
3. Live staging smoke test and the real ChatGPT connector E2E (mission §3–4)
   require an authorized, reachable staging endpoint plus interactive ChatGPT
   UI access; neither exists in this environment. Not attempted, not claimed.
4. Production rollout/rollback plan (mission §5) is drafted only after the
   above; no production action taken.