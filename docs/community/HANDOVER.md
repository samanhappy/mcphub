# Community handover

2026-12-08: upstream fork created; mirror branch initialized; catalogue repo created with 3 optional integrations and passing offline/CI tests. This branch introduces a source-level modern discovery retry and safe error category logging. The source change is generic, not a local dist.js overlay. It deliberately does not retain stale tool definitions after failed revalidation, or change authorization or invocation retry policy.

Acceptance remains separate: focused tests and TypeScript/lint, complete upstream CI, candidate build and smoke, OAuth isolation/revocation/refresh, denied tool checks and disposable mutation. Do not mark checks complete without evidence. Source-based equivalents of the historical OAuth and atomic persistence patches have not been ported; check what upstream has already fixed and reproduce remaining bugs with synthetic fixtures. Personal OAuth errors that lose structured status during redaction are not retried until a safe typed error propagation design is tested. Persistent discovery failure still uses upstream route behavior; better caller-facing error semantics require review.

Next: validate this branch and merge only after checks; configure Actions permissions; run sync dry run; build candidate; verify GHCR visibility and test real integrations. Stable promotion and production cutover must remain disabled until evidence is recorded. Do not use any production account in CI.

## Atomic file persistence

The file-backed configuration writers (configuration module, DAO, legacy token scrub) now use an exclusive private temporary directory on the same filesystem and rename after a flushed write. Failed writes invalidate mutable caches; they do not truncate the prior file. Existing symlinks are resolved before replacement. New files are mode 0600. A single-file Docker bind mount cannot be atomically replaced; mount the enclosing writable directory instead. This is not a multi-process locking mechanism or a guarantee of persistence through power loss; database mode is recommended for replicas. CI and staging verification remain required.
## Personal OAuth discovery diagnostics

Upstream already coalesces concurrent refreshes for a binding (see tests/integration/personal-oauth.test.ts). Reuse those tests; do not introduce a second refresh engine. The community retry now retains a finite safe error category through the personal client redaction wrapper via a WeakMap, without retaining the original exception. Existing invalidated/disconnected runtime checks still prohibit retries; authentication errors and rate limits are not retried. Focused CI includes existing upstream personal OAuth integration tests. Actual provider consent and rotation are separate gates.

## Multiarchitecture release and updater preparation (2026-12-08)

Community candidate now runs on trusted main pushes and explicit dispatch. Native AMD64 and ARM64 builds stage an image with SBOM/provenance, then test the exact digest; candidate publication requires both tests. Stable promotion checks the candidate index digest, both platforms and the published tags, while preserving manual approval and the disabled-by-default stable gate. Upstream release-publishing jobs are disabled in this fork to avoid using upstream credentials. The Watchtower procedure starts in monitor-only mode and documents the upstream project's archival. See RELEASE.md. These workflow changes are prepared on the topic branch; actual candidate publication, package visibility, vulnerability scans, live-account acceptance, updater compatibility and rollback remain unverified. Production has not been switched.

## Targeted tool discovery error semantics (2026-12-08)

Single-upstream tool routes now distinguish persistent discovery failure from an absent tool. A failed list is not presented as an empty successful catalogue; a failed invocation returns a safe category and does not execute the tool. Multi-upstream partial results remain unchanged. The real downstream transport regression injects transient and authorization failures into an isolated synthetic upstream client, tests recovery, bounded retry and zero writes on failure. Await CI evidence before publishing or replacing the production image. No upstream submission is claimed by this change.
