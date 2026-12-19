---
name: verify-mcphub-image
description: Run a local Docker smoke test of MCPHub edge or another specified MCPHub image. Use for 镜像实测、核心功能冒烟、验证 Docker 发布镜像 or checking startup, auth, MCP routing and restart persistence.
---

# MCPHub Docker smoke test

From the repository root with Docker and OpenSSL available, run

```sh
bash .agents/skills/verify-mcphub-image/scripts/run.sh
```

Default to pulling samanhappy/mcphub:edge. Pass a full image reference to test another build. For a local-only check use `--local` before the optional image. Keep the requested tag or digest on failure.

The disposable container has no external network, ports or host mounts. The probe uses dashboard x-auth-token for management and a separate Bearer key for Streamable HTTP. It checks a real stdio echo subprocess through both routes before and after restarting the same container. A fresh key is issued each pass.

Report the tested image ID and available digest, failed stage, startup warnings and cleanup outcome. A missing settings file on first boot can be transient. Check login and restart results before classifying it. Never paste raw logs or credentials. Limit claims to HTTP assets, file-backed settings and the tested routes. Browser interaction, database mode and external upstreams need separate checks.
