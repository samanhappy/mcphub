# Release and upstream synchronization

## Bootstrap (one-time, repository administrator)
1. This is a true fork of [samanhappy/mcphub](https://github.com/samanhappy/mcphub); keep the upstream source, license and Dockerfile. Inherited upstream Docker Hub, NPM and release publishing jobs are disabled in this fork. Never reuse the upstream publisher's credentials or publish an image pretending to be the upstream image.
2. Enable GitHub Actions. If you want scheduled upstream sync, enable its repository-scoped GITHUB_TOKEN permissions to create branches and draft PRs. Keep required checks and reviewed merges. Do not force-sync or auto-merge unreviewed upstream code.
3. Protect main; configure the protected environment community-stable with maintainer approval. Leave COMMUNITY_STABLE_ENABLED unset until live acceptance is complete.
4. Verify GHCR package linkage, visibility and pull permissions. A public source repository does not guarantee a public container package.

## Image identities
- Official MCPHub: `docker.io/samanhappy/mcphub:1.3.8` or `:latest`, verified as a multiarchitecture release on 2026-12-08. It does NOT contain fork-only fixes.
- Official GitHub MCP local server: `ghcr.io/github/github-mcp-server:latest`. The hosted GitHub MCP endpoint is not a Docker service on your server.
- Community fork: `ghcr.io/estcool9/mcphub:candidate-<sha>` for verification; `:stable` for approved deployments only. The stable tag is not assumed to exist.

## Sync
The scheduled workflow fetches the latest stable upstream tag and verifies it is a commit. It advances the mirror only by fast-forward, skips releases already contained in main, and opens a draft PR for new releases. It never automatically resolves conflicts or merges. Review changes and trigger CI where required. If the mirror diverges, stop and investigate, do not force-reset.

## Candidate
After a reviewed merge to main (or explicit main dispatch), the workflow runs upstream lint, builds and tests. Native AMD64 and ARM64 runners independently build the original Dockerfile with revision/source labels, SBOM and provenance, push unique staging tags and pull and smoke-test the exact returned digests. Both tests must succeed before the final candidate index is assembled. The candidate must contain both tested platform manifests. Existing candidate tags are not overwritten. Never deploy a staging tag. Retain the successful run URL and the candidate index digest; verify the generated attestations and scan both platforms before promotion.

## Stable promotion
Manual promotion remains disabled until COMMUNITY_STABLE_ENABLED=true. Set it only after confirming protected environment approvals, package visibility, immutable candidate, scan/SBOM/provenance, successful isolated tests with real test accounts and migration/rollback rehearsal. Supply exact commit SHA, candidate index digest and evidence URL. The workflow verifies a successful main candidate run, both platforms, the source and revision labels, and the index digest; it creates stable and community-SHA tags from the exact digest without rebuilding, then verifies them.

## Watchtower compatibility
Use the fork's moving stable tag, not the upstream latest tag, a staging tag or an immutable digest, if automatic updates are intended. Example **after** publication, staging validation and backup (merge these fields into the existing Compose service; preserve its other settings, volumes, networks and environment):

```yaml
image: ghcr.io/estcool9/mcphub:stable
labels:
  com.centurylinklabs.watchtower.enable: "true"
  com.centurylinklabs.watchtower.monitor-only: "true"
```

With a compatible existing updater, start in monitor-only mode, confirm the registry digest and notification, then enable automatic replacement after approval (remove or change the monitor-only label, and check global updater settings). Scope the updater to explicitly enabled containers; do not enable it for every service. If registry authentication is needed, configure a pull-only registry credential outside this repository. Do not mount the Docker socket in MCPHub.

The original containrrr/watchtower project was archived on 2025-12-17 and is unmaintained. Evaluate the maintenance and Docker API compatibility of the installed updater; do not blindly install a fork. See [upstream archive notice](https://github.com/containrrr/watchtower/discussions/2135) and [container selection](https://containrrr.dev/watchtower/container-selection/). Watchtower does not validate application compatibility or restore data. Keep the prior digest and compatible data backup, verify a disposable update and rollback, and migrate any existing custom authentication/routes before switching the production image.

Atomic settings saves require a writable **directory** mount (not an individual bind-mounted file). Preserve the whole persistent data directory, database where applicable, encryption key material and configuration. No live server is changed by this documentation.
