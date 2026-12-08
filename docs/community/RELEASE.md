# Release and upstream synchronization

## Bootstrap (one-time, repository administrator)
1. Enable GitHub Actions for this fork. Review inherited upstream workflows; do not use upstream v* tags or publish upstream package names. Keep the upstream license.
2. Allow the scheduled community sync workflow to create branches and draft PRs using the repository GITHUB_TOKEN (repository Actions settings: allow GitHub Actions to create pull requests). If disallowed, use a reviewed GitHub App restricted to this repository; never a broad personal token. Enable scheduled workflows on the default branch. Workflows created with GITHUB_TOKEN may require explicit CI dispatch.
3. Protect main: required upstream and community checks, no force pushes, reviewed PRs; restrict release permissions. Configure protected environment community-stable with maintainer approval. Leave COMMUNITY_STABLE_ENABLED unset until live acceptance is complete.
4. For GHCR, verify the package is linked to this repository and set intended public visibility. Do not assume package visibility follows the repository automatically.

## Sync
The scheduled workflow fetches the latest stable upstream tag and verifies it is a commit. It advances the mirror only by fast-forward, skips releases already contained in main, and opens a draft PR for new releases. It never automatically resolves conflicts or merges. Review changes and trigger CI where required. If the mirror diverges, stop and investigate, do not force-reset.

## Candidate
After reviewed merge, dispatch Community candidate on main. It runs lint/typecheck and upstream tests, builds the Docker image, checks isolated health, and pushes a candidate-SHA tag to GHCR only on success. Initial build target: runner architecture (amd64); ARM64 and supply-chain scanning remain gates before stable. Record exact image digest and CI evidence. Use the same candidate for integration and migration testing.

## Stable promotion
The manual workflow is deliberately disabled until COMMUNITY_STABLE_ENABLED=true. Set it only after confirming protected environment approvals, package visibility, immutable candidate, security scan/SBOM/provenance, supported platform(s), successful isolated tests with real test accounts and migration/rollback rehearsal. Supply exact commit SHA, digest and evidence URL. The workflow confirms candidate digest and image revision/source, checks successful candidate workflow, then tags the identical digest stable and versioned community-SHA. No rebuild during promotion.

Watchtower example (only after stable exists and is approved):

```yaml
image: ghcr.io/estcool9/mcphub:stable
labels:
  com.centurylinklabs.watchtower.enable: "true"
```

Backup before schema migrations; retain prior digest and compatible data backup. Watchtower does not validate application compatibility or restore data. For an existing customized deployment, do not point at stable until all necessary patches and auth routes have been migrated. No Docker socket in the hub.
