---
name: verify-mcphub-image
description: Run a local Docker smoke test or cross-version upgrade and rollback check of MCPHub edge or another specified MCPHub image. Use for 历史版本升级兼容性、滚动升级、数据库迁移验证、版本回滚、镜像实测、核心功能冒烟、验证 Docker 发布镜像 or checking startup, auth, MCP routing and restart persistence.
---

# MCPHub Docker verification

## Single-image smoke test

From the repository root with Docker and OpenSSL available, run

```sh
bash .agents/skills/verify-mcphub-image/scripts/run.sh
```

Default to pulling samanhappy/mcphub:edge. Pass a full image reference to test another build. For a local-only check use `--local` before the optional image. Keep the requested tag or digest on failure.

The disposable container has no external network, ports or host mounts. The probe uses dashboard x-auth-token for management and a separate Bearer key for Streamable HTTP. It checks a real stdio echo subprocess through both routes before and after restarting the same container. A fresh key is issued each pass.

Report the tested image ID and available digest, failed stage, startup warnings and cleanup outcome. A missing settings file on first boot can be transient. Check login and restart results before classifying it. Never paste raw logs or credentials. Limit claims to HTTP assets, file-backed settings and the tested routes. Browser interaction, database mode and external upstreams need separate checks.

## Upgrade and application rollback

Use the following from the repository root for cross-version checks. Select the deployed version or latest stable release as the primary baseline. Test older migration boundaries separately. Use two trusted local images, with the baseline first. Record immutable IDs and flag identical IDs as a restart control. The scripts do not pull images.

```sh
bash .agents/skills/verify-mcphub-image/scripts/upgrade.sh file "$OLD_IMAGE" "$NEW_IMAGE"
bash .agents/skills/verify-mcphub-image/scripts/upgrade.sh postgres "$OLD_IMAGE" "$NEW_IMAGE"
```

Run both modes for a general compatibility request. PostgreSQL requires a local `pgvector/pgvector:pg16` image. The runner uses disposable volumes, an internal Docker network and the repository's replica fixtures. It expects Node-based MCPHub images supporting the fixture APIs, readiness and the MCP 2026-07-28 protocol. A failure during seed means the baseline or harness needs investigation before attributing a regression to the candidate.

- Seed on the old image. Reuse its JWT, API key, group ID and encrypted binding across containers. Check MCP and REST against the isolated OpenAPI upstream.
- In PostgreSQL mode, run each version's setup once. Run candidate setup while the old node is live, then check the candidate and old peer. Each setup container has a 120-second limit. Set `MCPHUB_SETUP_TIMEOUT_SECONDS` to a positive integer up to 99999 for slower hosts. A timeout fails the run and triggers cleanup. Serving nodes keep schema synchronization disabled.
- Upgrade, change the binding, roll back the application on the same data and re-upgrade. Verify the new binding survives both transitions.
- Report each mode and stage separately, including cleanup. A failed stage leaves later stages untested. For a failure, compare the same baseline against the unmodified release before assigning cause. Keep logs and secrets private.

Application rollback leaves migrated data in place. Backup restoration requires a separate drill using a pre-upgrade snapshot restored to a fresh disposable database. Do not claim coverage of backup recovery, external OAuth, browser flows, session continuity or production load from this runner. For changes affecting those areas, add targeted checks and report any remaining gaps.
