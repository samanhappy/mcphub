# MCPHub

> An open-source, self-hosted MCP gateway and control plane for connecting, controlling, and operating MCP servers.

[![CI](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml/badge.svg)](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@samanhappy/mcphub)](https://www.npmjs.com/package/@samanhappy/mcphub)
[![Docker pulls](https://img.shields.io/docker/pulls/samanhappy/mcphub)](https://hub.docker.com/r/samanhappy/mcphub)
[![License](https://img.shields.io/github/license/samanhappy/mcphub)](LICENSE)
[![Discord](https://img.shields.io/badge/discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/2BJehJZVH5)
[![GitHub stars](https://img.shields.io/github/stars/samanhappy/mcphub?style=social)](https://github.com/samanhappy/mcphub/stargazers)
[![Enterprise](https://img.shields.io/badge/Enterprise-Early_Access-0f62fe)](https://www.mcphub.app/pricing)

English | [Français](README.fr.md) | [中文版](README.zh.md) | [日本語](README.ja.md) | [Русский](README.ru.md) | [Tiếng Việt](README.vi.md)

MCPHub provides a unified control point between AI clients and MCP servers. Connect local and remote MCP servers once, organize and route their capabilities through stable endpoints, control access with authentication, scoped credentials, and per-user visibility, and operate everything with centralized logs, activity tracking, and health monitoring.

It works with MCP clients such as Claude Code, Cursor, Cherry Studio, OpenWebUI, and other MCP-compatible applications.

![Dashboard Preview](assets/dashboard.png)

## 🌐 Website, Demo & Docs

- **Website**: [mcphub.app](https://www.mcphub.app/)
- **Documentation**: [docs.mcphub.app](https://docs.mcphub.app/)
- **Demo Environment**: [demo.mcphub.app](https://demo.mcphub.app/)
- **Enterprise (Early Access)**: [MCPHub Enterprise](https://www.mcphub.app/pricing) — Management-plane RBAC, Identity Federation (Entra ID, Keycloak, Casdoor), full source & perpetual org license ($499 one-time)

## 🚀 Features

### Connect once, expose everywhere

- **Smart Routing** ⭐ - AI-powered tool discovery using vector semantic search ([Learn more](https://docs.mcphub.app/features/smart-routing))
- **Code Mode** - Opt-in for Smart Routing: the model writes a short JavaScript snippet that searches and calls tools inside a sandbox and returns only the final result, cutting round trips and tokens ([Learn more](https://docs.mcphub.app/features/code-mode))
- **Unified MCP Gateway** - Expose all connected servers through stable MCP endpoints, including routes for groups and individual servers
- **Server Aliases and Routing** - Define aliases and route clients to all servers, specific groups, individual servers, or smart routing
- **SSE / Streamable HTTP / stdio Support** - Connect local and remote MCP servers over the supported transports
- **File Staging** - Let stdio tools accept an uploaded copy of a client file or write a result the hub serves as a one-time download ([Learn more](docs/features/file-staging.mdx))
- **Skills over MCP** - Publish or pause Agent Skills by endpoint. Groups can use the native Skills extension, MCP tools, or automatic compatibility ([Learn more](docs/features/skills.mdx))
- **Hot-Swappable Config** - Add, remove, or update servers without downtime

### Control access and credentials

- **Per-user Credentials** ⭐ - Bind personal keys to one shared server, with encrypted storage and isolated stdio runtimes ([Learn more](docs/features/per-user-credentials.mdx))
- **Authentication and Access Control** - Use OAuth 2.0, bearer keys, passkeys, and server or group visibility controls to manage access
- **OAuth 2.0 Support** ⭐ - Both client and server modes for secure authentication ([Learn more](https://docs.mcphub.app/features/oauth))
- **Social Login** - Seamless GitHub and Google login support with Better Auth integration (requires Database Mode)
- **Server and Group Management** - Organize servers into groups, manage visibility, and control Tool, Prompt, and Resource exposure

### Operate with confidence

- **Logs and Observability** - Inspect tool-call activity, request status, latency, and server logs
- **Health Checks** - Monitor connection health and server status from one place
- **Web Dashboard** - Manage server configuration and runtime operations from a browser
- **MCP Apps Proxy** - Transparently forward interactive MCP Apps on single-server routes ([Learn more](https://docs.mcphub.app/features/mcp-apps))
- **Tool Result Compression** - Transparently reduce large text tool outputs before they reach clients
- **Database Mode** - Store configuration in PostgreSQL for production environments ([Learn more](https://docs.mcphub.app/configuration/database-configuration))
- **Multiple Replicas** - Share PostgreSQL configuration with explicit session affinity and reconnect boundaries ([Deployment guide](https://docs.mcphub.app/configuration/replicas))
- **Docker-Ready** - Deploy instantly with containerized setup

## 🔧 Quick Start

### Prerequisites

- **Docker** (recommended) — the fastest way to run MCPHub; all commands below use it
- **Node.js** `>=22.0.0` and **pnpm** `10.34.9` — only needed to run from source or develop locally (see [Local Development](#local-development))

### Start with Docker

```bash
docker run -p 3000:3000 -v ./data:/app/data samanhappy/mcphub
```

Open `http://localhost:3000` and log in with username `admin`. On first launch, if no `ADMIN_PASSWORD` environment variable is set, a random password is generated and printed to the server logs.

Settings, users, and credential bindings persist in `./data` by default.

Want your own servers? Before the first launch, create `data/mcp_settings.json` (see [Configuration](#configuration)). After launch, add servers in the dashboard or edit the existing file and restart MCPHub.

### Configuration

Create `data/mcp_settings.json` before the first launch:

```json
{
  "mcpServers": {
    "time": {
      "command": "npx",
      "args": ["-y", "time-mcp"]
    },
    "fetch": {
      "command": "uvx",
      "args": ["mcp-server-fetch"]
    }
  }
}
```

📖 See [Configuration Guide](https://docs.mcphub.app/configuration/mcp-settings) for full options including OAuth, environment variables, and more.

### Docker Deployment

See [Start with Docker](#start-with-docker) for the copy-paste command. Keep `./data` mounted so settings, users, and credential bindings survive container recreation.

Two image variants are published under `samanhappy/mcphub`:

- **`latest`** — the default image. Includes Node.js/pnpm, Python, uv/uvx, Git, and build tools. Covers most MCP servers.
- **`latest-full`** — the extended image. Adds Rust toolchain (Cargo/rustc), Docker Engine, and Playwright browsers (Chrome + Firefox, amd64 only). Use this for Rust-based servers or container-in-container workflows. Larger download.

See [Docker Setup](https://docs.mcphub.app/configuration/docker-setup) for build options and Docker-in-Docker configuration.

[Self-host on a VPS with Docker Compose and Caddy (Simafri guide)](https://www.simafri.com/en/guides/self-host-mcphub/): a step-by-step walkthrough that sets `ADMIN_PASSWORD`, `JWT_SECRET` and `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` before the first start, serves HTTPS through Caddy, and covers backups and upgrades.

### Privileged tool approvals (fork)

After normal policy checks, `privileged` requires one approval for the exact arguments. `privileged_tool` allows repeat use with any arguments during a time window. Exact wins if both tags are present. Upgrade the gateway **before** using the new tag. Older versions ignore it.

Use a dedicated system bearer key per agent. Register its ID with the approval workflow and restrict the key to the required servers or groups. Jobs sharing a key share matching grants across reconnects. Keep the key value out of the workflow and Slack.

Set these on the MCPHub container and keep `/app/data` on a persistent, writable volume. The approval store uses SQLite on a single MCPHub instance.

| Variable | Purpose |
| --- | --- |
| `MCPHUB_APPROVAL_WEBHOOK_URL` | HTTPS URL of the approval workflow |
| `MCPHUB_APPROVAL_SECRET` | Dedicated shared signing secret of at least 32 bytes |
| `MCPHUB_APPROVAL_INCLUDE_ARGUMENTS` | Set to `true` for exact review of nonempty arguments. Recognized secrets block exact review. Tool-wide requests omit values. |
| `MCPHUB_APPROVAL_DIAGNOSTICS` | Set to `true` temporarily to log per-process fingerprints for comparing approval retries. The log includes the approval ID and known metadata field names. It omits raw arguments, configuration, and credential values. |

Call `mcphub_request_access` on the target route with a reason and up to 20 items, e.g. `{"reason":"Check metrics","items":[{"tool":"search_docs","arguments":{"query":"histograms"}}]}`. Check `mcphub_request_status` with `{"requestIds":["<receipt>"]}`. Neither operation dispatches tools. Unplanned tagged calls can also return pending. After approval, invoke the tool normally on the same route. A consumed exact call needs a fresh explicit request. Staged references and unreviewable exact requests are blocked.

The version 2 webhook receives a verified key ID, a receipt, a fresh nonce and an operation (`plan`, `status` or `invoke`). Verify HMAC-SHA256 in `X-MCPHub-Approval-Signature` using lowercase hex over `mcphub-approval-request-v1\n` plus the raw body. Sign the response the same way with `mcphub-approval-response-v1\n`. Use a single newline in each prefix. Echo the request ID and nonce within four seconds, e.g. `{"requestId":"…","nonce":"…","decision":"pending"}`. Other decisions are `unregistered`, `deny`, `expired` and `allow`. An allow requires `until` in epoch milliseconds within 24 hours. The gateway checks each use, atomically consumes exact approvals before dispatch and blocks on errors.

GitHub Actions publishes public amd64 images to `ghcr.io/mattmusky/mcphub`. Branch pushes publish `sha-<full commit SHA>`, and the default branch also updates `latest`. The Docker host can pull these images without registry credentials.

### One-Click Deploy

<a href="https://repocloud.io/details/MCPHub/"><img src="https://d16t0pc4846x52.cloudfront.net/deploylobe.svg" alt="Deploy on RepoCloud" height="42"></a>
<a href="https://railway.com/deploy/mcphub"><img src="https://railway.com/button.svg" alt="Deploy on Railway" height="42"></a>

### Upgrading deployments with personal credentials

Database mode requires a persistent `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` or an existing key file; it no longer generates a local key automatically. Before replacing a working container, back up its original key and preserve the same value in deployment secrets. A database backup alone cannot recover encrypted credentials if the key is lost. See the [Credential Key Upgrade and Recovery Guide](docs/configuration/credential-key-upgrade.mdx) for working deployments and recovery after a failed upgrade.

### Access Dashboard

Open `http://localhost:3000` (see [Start with Docker](#start-with-docker) for login details). You can also pre-set the password:

```bash
# Docker: set admin password via environment variable
docker run -p 3000:3000 -v ./data:/app/data -e ADMIN_PASSWORD=your-secure-password samanhappy/mcphub
```

> **Tip:** Change the admin password after first login for security.

> **Headless mode:** Set `DISABLE_WEB=true` to skip serving the bundled dashboard UI and run MCPHub with only the backend/API and MCP endpoints. This is useful when you want to manage servers directly from `mcp_settings.json`.

### Connect AI Clients

Connect AI clients (Claude Desktop, Cursor, etc.) via:

```
http://localhost:3000/mcp           # All servers
http://localhost:3000/mcp/{group}   # Specific group
http://localhost:3000/mcp/{server}  # Specific server
http://localhost:3000/mcp/$smart    # Smart routing
http://localhost:3000/mcp/$smart/{group}  # Smart routing within group
```

Set `SMART_ROUTING_PATH=my_smart` to use `/mcp/my_smart` (and `/mcp/my_smart/{group}`) without `$`. Restart to apply; `/mcp/$smart` remains supported. Include `BASE_PATH` before `/mcp` when configured. The custom segment must not match an existing server name, group name or group ID.

> **Security note**: MCP endpoints require authentication by default to prevent accidental exposure. To allow unauthenticated MCP access, disable **Enable Bearer Authentication** in the Keys section. **Skip Authentication** only affects dashboard login. Use only in trusted environments.

📖 See [API Reference](https://docs.mcphub.app/api-reference) for detailed endpoint documentation.

## 📚 Documentation

| Topic                                                                          | Description                       |
| ------------------------------------------------------------------------------ | --------------------------------- |
| [Quick Start](https://docs.mcphub.app/quickstart)                             | Get started in 5 minutes          |
| [Configuration](https://docs.mcphub.app/configuration/mcp-settings)           | MCP server configuration options  |
| [Database Mode](https://docs.mcphub.app/configuration/database-configuration) | PostgreSQL setup for production   |
| [OAuth](https://docs.mcphub.app/features/oauth)                               | OAuth 2.0 client and server setup |
| [Smart Routing](https://docs.mcphub.app/features/smart-routing)               | AI-powered tool discovery         |
| [Code Mode](https://docs.mcphub.app/features/code-mode)                       | Orchestrate tools in a JS sandbox |
| [MCP Apps](https://docs.mcphub.app/features/mcp-apps)                         | Interactive Apps transparent proxy |
| [CLI Guide](https://docs.mcphub.app/features/cli)                             | Manage and call the hub from a terminal |
| [Docker Setup](https://docs.mcphub.app/configuration/docker-setup)            | Docker deployment guide           |

## 🧑‍💻 Local Development

```bash
git clone https://github.com/samanhappy/mcphub.git
cd mcphub
pnpm install
pnpm dev
```

Local development uses `admin` / `admin123` and stores its writable settings copy at `data/mcp_settings.dev.json`, so the repository `mcp_settings.json` stays credential-free.

> For Windows users, start backend and frontend separately: `pnpm backend:dev`, `pnpm frontend:dev`

📖 See [Development Guide](https://docs.mcphub.app/development) for detailed setup instructions.

## 🔍 Tech Stack

- **Backend**: Node.js, Express, TypeScript (ESM)
- **Frontend**: React, Vite, Tailwind CSS
- **Storage**: file-based `mcp_settings.json` by default; PostgreSQL via TypeORM with pgvector for Smart Routing
- **Auth**: JWT + bcrypt for local accounts, with optional passkeys (WebAuthn); bearer keys; built-in OAuth 2.0 server (`@node-oauth/oauth2-server`); optional Better Auth for GitHub/Google login
- **Protocol**: Model Context Protocol SDK

## 🏢 MCPHub Enterprise

MCPHub Community Edition stays free and open source under Apache 2.0. **MCPHub Enterprise v1.0.0 (Early Access)** is available now as a **$499 USD one-time perpetual commercial license** for a single organization's internal self-hosted use — with no per-seat, per-instance, or tool-call limits.

- **Management-plane RBAC & custom roles** ([Docs](https://docs.mcphub.app/features/rbac)) — Delegate MCP group management, prompts/resources/skills maintenance, or audit log access without granting full admin rights.
- **Enterprise Identity Federation** ([Docs](https://docs.mcphub.app/features/identity-federation)) — OIDC Group Mapping (Microsoft Entra ID reference integration) and OAuth 2.0 Token Exchange (RFC 8693, verified on Keycloak 26.2+ and Casdoor v4.32+; Microsoft Entra ID OBO in Beta).
- **Full source & private multi-arch images** — Buildable Enterprise source code, private `linux/amd64` + `linux/arm64` GHCR images with SBOMs and `SHA256SUMS`, and Docker Compose templates.
- **Direct maintainer access** — Technical assistance on Enterprise deployments (reasonable availability, no SLA; separate terms for OEM, embedded/SaaS, or custom development).

[Explore & Buy Early Access →](https://www.mcphub.app/pricing) · [Enterprise Roadmap →](https://www.mcphub.app/roadmap) · [Design Partner Program →](https://www.mcphub.app/pricing/apply) · [Launch Announcement →](https://github.com/samanhappy/mcphub/discussions/1829)

## 👥 Contributing

Contributions welcome! See our [Discord community](https://discord.gg/2BJehJZVH5) for discussions and support.

## ❤️ Sponsor

[![Sponsor samanhappy](https://img.shields.io/badge/Sponsor-samanhappy-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/samanhappy)

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/samanhappy)

Chinese users can also support via WeChat Pay — see [中文版](README.zh.md).

## Acknowledgements

- [AtomGit](https://atomgit.com/samanhappy/mcphub): Hosts MCPHub in China, making the project easier to access for users in mainland China.

## 🌟 Star History

[![Star History Chart](https://star-history.dera.page/svg?repos=samanhappy/mcphub&type=Date)](https://star-history.dera.page/#samanhappy/mcphub&Date)

## 📄 License

Licensed under the [Apache 2.0 License](LICENSE).
