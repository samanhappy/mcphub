# MCPHub

> 开源、自托管的 MCP 网关与控制平面，用于连接、控制和运行 MCP 服务器。

[![CI](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml/badge.svg)](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@samanhappy/mcphub)](https://www.npmjs.com/package/@samanhappy/mcphub)
[![Docker pulls](https://img.shields.io/docker/pulls/samanhappy/mcphub)](https://hub.docker.com/r/samanhappy/mcphub)
[![License](https://img.shields.io/github/license/samanhappy/mcphub)](LICENSE)
[![Discord](https://img.shields.io/badge/discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/2BJehJZVH5)
[![GitHub stars](https://img.shields.io/github/stars/samanhappy/mcphub?style=social)](https://github.com/samanhappy/mcphub/stargazers)
[![Enterprise](https://img.shields.io/badge/Enterprise-Early_Access-0f62fe)](https://www.mcphub.app/zh/pricing)

[English](README.md) | [Français](README.fr.md) | 中文版 | [日本語](README.ja.md) | [Русский](README.ru.md) | [Tiếng Việt](README.vi.md) | [العربية](README.ar.md) | [한국어](README.ko.md) | [Türkçe](README.tr.md)

MCPHub 是 AI 客户端与 MCP 服务器之间的统一控制点。一次连接本地和远程 MCP 服务器，通过稳定端点组织和路由其能力，借助身份认证、限定作用域的凭据和用户级可见性控制访问，并通过集中日志、活动追踪和健康监控统一运行与管理。

兼容 Claude Code、Cursor、Cherry Studio、OpenWebUI 及其他支持 MCP 的应用。

![控制面板预览](assets/dashboard.zh.png)

## 🌐 官网、演示与文档

- **官网**: [mcphub.app](https://www.mcphub.app/zh)
- **文档**: [docs.mcphub.app](https://docs.mcphub.app/)
- **演示环境**: [demo.mcphub.app](https://demo.mcphub.app/)
- **企业版（Early Access）**: [MCPHub 企业版](https://www.mcphub.app/zh/pricing) — 管理面 RBAC、企业身份联邦（Entra ID、Keycloak、Casdoor）、完整源码与单组织永久商业许可（一次性 $499）

## 🚀 功能亮点

### 一次连接，随处暴露

- **智能路由** ⭐ - 基于向量语义搜索的 AI 工具发现 ([了解更多](https://docs.mcphub.app/zh/features/smart-routing))
- **代码模式（Code Mode）** - 智能路由的可选功能：模型编写一段 JavaScript，在沙箱中搜索并调用工具，只返回最终结果，减少往返次数和 token 消耗 ([了解更多](https://docs.mcphub.app/zh/features/code-mode))
- **统一 MCP 网关** - 通过稳定的 MCP 端点暴露所有已连接的服务器，也支持分组和单服务器路由
- **服务器别名与路由** - 设置别名，并将客户端路由到所有服务器、指定分组、单个服务器或智能路由
- **SSE / Streamable HTTP / stdio 支持** - 通过支持的传输方式连接本地和远程 MCP 服务器
- **文件暂存** - 让 stdio 工具接收客户端文件的上传副本，或把结果写出来由 hub 以一次性下载链接提供 ([了解更多](docs/zh/features/file-staging.mdx))
- **通过 MCP 发布技能** - 按端点发布或暂停 Agent Skills，分组支持原生扩展、MCP 工具和自动兼容 ([了解更多](docs/zh/features/skills.mdx))
- **热插拔配置** - 无需停机即可添加、移除或更新服务器

### 管控访问与凭据

- **个人凭据** ⭐ - 一个共享服务器支持每位用户独立绑定密钥，加密保存并隔离 stdio 运行进程（[了解更多](docs/zh/features/per-user-credentials.mdx)）
- **身份认证与访问控制** - 使用 OAuth 2.0、Bearer Key、通行密钥以及服务器或分组可见性控制访问权限
- **OAuth 2.0 支持** ⭐ - 客户端和服务端模式，实现安全认证 ([了解更多](https://docs.mcphub.app/zh/features/oauth))
- **社交一键登录** - 通过 Better Auth 集成支持 GitHub 和 Google 快捷登录（需启用数据库模式）
- **服务器与分组管理** - 组织服务器分组，管理可见性，并控制 Tool、Prompt 与 Resource 的暴露范围

### 稳定运行

- **日志与可观测性** - 查看工具调用活动、请求状态、延迟和服务器日志
- **健康检查** - 在一个地方监控连接健康状况和服务器状态
- **Web 控制台** - 通过浏览器管理服务器配置和运行状态
- **工具结果压缩** - 在返回客户端前透明压缩大型文本工具输出
- **数据库模式** - 将配置存储在 PostgreSQL 中，适用于生产环境 ([了解更多](https://docs.mcphub.app/zh/configuration/database-configuration))
- **多副本部署** - 共享 PostgreSQL 配置，明确会话亲和性与故障重连边界 ([部署指南](https://docs.mcphub.app/zh/configuration/replicas))
- **Docker 就绪** - 容器化部署，开箱即用

## 🔧 快速开始

### 前置条件

- **Docker**（推荐）—— 运行 MCPHub 最快的方式，下面的命令都基于它
- **Node.js** `>=22.0.0` 和 **pnpm** `10.34.9` —— 仅从源码运行或参与本地开发时需要（见[本地开发](#本地开发)）

### 使用 Docker 启动

```bash
docker run -p 3000:3000 -v ./data:/app/data samanhappy/mcphub
```

打开 `http://localhost:3000`，使用用户名 `admin` 登录。首次启动时，如果未设置 `ADMIN_PASSWORD` 环境变量，系统将自动生成随机密码并输出到服务器日志中。

配置、用户和凭据绑定默认持久化到 `./data`。

想用自己的服务器？首次启动前，创建 `data/mcp_settings.json`（见[配置](#配置)）。启动后，可在控制台添加服务器，或编辑现有配置文件并重启 MCPHub。

### 配置

首次启动前，创建 `data/mcp_settings.json` 文件：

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

📖 查看[配置指南](https://docs.mcphub.app/zh/configuration/mcp-settings)了解完整选项，包括 OAuth、环境变量等。

### Docker 部署

可复制的命令见[使用 Docker 启动](#使用-docker-启动)。请保持挂载 `./data`，这样配置、用户和凭据绑定在容器重建后不会丢失。

`samanhappy/mcphub` 提供两种镜像变体：

- **`latest`**（默认镜像）— 包含 Node.js/pnpm、Python、uv/uvx、Git、构建工具，覆盖大多数 MCP server 场景。
- **`latest-full`**（扩展镜像）— 在 `latest` 基础上增加 Rust 工具链（Cargo/rustc）、Docker Engine，以及 Playwright 浏览器（Chrome + Firefox，仅限 amd64）。适合需要运行 Rust MCP server 或容器嵌套的场景。镜像体积更大。

构建选项与 Docker-in-Docker 配置详见 [Docker 部署文档](https://docs.mcphub.app/zh/configuration/docker-setup)。

### 使用个人凭据的部署如何升级

数据库模式需要持久化的 `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` 或已有密钥文件，不再自动生成本地密钥。更换仍可正常使用的容器前，请备份原密钥，并在部署密钥配置中保留相同值。密钥丢失后，仅有数据库备份无法恢复加密凭据。正常部署的升级步骤和升级后无法使用的恢复方法，见[凭据密钥升级与恢复指南](docs/zh/configuration/credential-key-upgrade.mdx)。

### 访问控制台

打开 `http://localhost:3000`（登录方式见[使用 Docker 启动](#使用-docker-启动)）。也可以预先设置密码：

```bash
# Docker：通过环境变量设置管理员密码
docker run -p 3000:3000 -v ./data:/app/data -e ADMIN_PASSWORD=your-secure-password samanhappy/mcphub
```

> **提示：** 首次登录后请及时修改管理员密码以确保安全。

> **无界面模式：** 设置 `DISABLE_WEB=true` 后，MCPHub 将不再提供内置控制台 UI，只保留后端/API 与 MCP 端点。适合直接通过 `mcp_settings.json` 管理服务的场景。

### 连接 AI 客户端

通过以下地址连接 AI 客户端（Claude Desktop、Cursor 等）：

```
http://localhost:3000/mcp           # 所有服务器
http://localhost:3000/mcp/{group}   # 特定分组
http://localhost:3000/mcp/{server}  # 特定服务器
http://localhost:3000/mcp/$smart    # 智能路由
http://localhost:3000/mcp/$smart/{group}  # 智能路由（特定分组）
```

设置 `SMART_ROUTING_PATH=my_smart` 后，可使用不含 `$` 的 `/mcp/my_smart` 和 `/mcp/my_smart/{group}`。修改后重启生效，旧 `/mcp/$smart` 地址继续可用；配置了 `BASE_PATH` 时需加在 `/mcp` 前。自定义路径段不能与已有服务器名、分组名或分组 ID 冲突。

> **安全提示**：MCP 端点默认需要身份验证，以避免意外暴露。若需对 MCP 端点开放匿名访问，请在密钥设置中关闭 **启用 Bearer 认证**。**免登录开关**仅影响仪表盘登录。仅建议在受信任环境中使用。

📖 查看 [API 参考](https://docs.mcphub.app/zh/api-reference)了解详细的端点文档。

## 📚 文档

| 主题                                                                           | 描述                         |
| ------------------------------------------------------------------------------ | ---------------------------- |
| [快速开始](https://docs.mcphub.app/zh/quickstart)                             | 5 分钟快速上手               |
| [配置指南](https://docs.mcphub.app/zh/configuration/mcp-settings)             | MCP 服务器配置选项           |
| [数据库模式](https://docs.mcphub.app/zh/configuration/database-configuration) | PostgreSQL 生产环境配置      |
| [OAuth](https://docs.mcphub.app/zh/features/oauth)                            | OAuth 2.0 客户端和服务端配置 |
| [智能路由](https://docs.mcphub.app/zh/features/smart-routing)                 | AI 驱动的工具发现            |
| [代码模式](https://docs.mcphub.app/zh/features/code-mode)                     | 在 JS 沙箱中编排工具调用        |
| [CLI 指南](https://docs.mcphub.app/zh/features/cli)                           | 终端管理与工具调用           |
| [Docker 部署](https://docs.mcphub.app/zh/configuration/docker-setup)          | Docker 部署指南              |

## 🧑‍💻 本地开发

```bash
git clone https://github.com/samanhappy/mcphub.git
cd mcphub
pnpm install
pnpm dev
```

本地开发默认使用 `admin` / `admin123`，并将可写配置副本保存到 `data/mcp_settings.dev.json`，仓库里的 `mcp_settings.json` 不包含默认凭证。

> Windows 用户需分别启动后端和前端：`pnpm backend:dev`，`pnpm frontend:dev`

📖 查看[开发指南](https://docs.mcphub.app/zh/development)了解详细设置说明。

## 🔍 技术栈

- **后端**：Node.js、Express、TypeScript（ESM）
- **前端**：React、Vite、Tailwind CSS
- **存储**：默认基于文件的 `mcp_settings.json`；可选 PostgreSQL（TypeORM + pgvector，用于智能路由）
- **认证**：本地账号使用 JWT + bcrypt，并可选用通行密钥（WebAuthn）；支持 Bearer Key、内置 OAuth 2.0 服务端（`@node-oauth/oauth2-server`），以及可选的 Better Auth（GitHub/Google 一键登录）
- **协议**：Model Context Protocol SDK

## 🏢 MCPHub 企业版

MCPHub 开源社区版持续基于 Apache 2.0 免费开放。**MCPHub Enterprise v1.0.0（Early Access）**现已正式上线，采用 **$499 美元一次性买断的组织级永久商业许可**（限单一法人组织内部自托管使用，不限人数、实例数与工具调用量）。

- **管理面 RBAC 与自定义角色**（[文档](https://docs.mcphub.app/zh/features/rbac)）— 按职责委派 MCP 分组管理、提示词/资源/技能维护或审计日志查看权限，无需授予全部超级管理员权限。
- **企业身份联邦**（[文档](https://docs.mcphub.app/zh/features/identity-federation)）— 支持 OIDC 群组映射（Microsoft Entra ID 参考集成）与 OAuth 2.0 令牌交换（RFC 8693，已在 Keycloak 26.2+ 与 Casdoor v4.32+ 实测验证；Microsoft Entra ID OBO 处于 Beta 阶段）。
- **完整企业版源码与私有镜像** — 提供可独立构建的企业版源码、多架构私有 GHCR 镜像（`linux/amd64`、`linux/arm64`，含 SBOM 与 `SHA256SUMS`）及 Docker Compose 部署模板。
- **维护者直连支持** — 覆盖企业版部署相关技术咨询（合理响应，无 SLA；OEM、嵌入式/对外 SaaS 与定制开发另行协商）。

[了解并购买 Early Access →](https://www.mcphub.app/zh/pricing) · [查看企业版路线图 →](https://www.mcphub.app/zh/roadmap) · [申请共创伙伴 →](https://www.mcphub.app/zh/pricing/apply) · [发布公告 →](https://github.com/samanhappy/mcphub/discussions/1829)

## 👥 贡献指南

欢迎加入企微交流共建群，由于群人数限制，有兴趣的同学可以扫码添加管理员为好友后拉入群聊。

### 提交 MCP 服务器到市场

请直接提交 PR，仅新增一个 `servers/<server-id>.json` 文件。可参考[现有配置](servers/)，说明安装条件、认证方式和费用。提交前在仓库根目录运行 `node scripts/validate-servers.js` 校验配置。请勿提交自动生成的 `servers.json`。

<img src="assets/wexin.png" width="350">

如果觉得项目有帮助，不妨请我喝杯咖啡 ☕️

[![Sponsor samanhappy](https://img.shields.io/badge/Sponsor-samanhappy-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/samanhappy)

<img src="assets/reward.png" width="350">

海外用户可通过 [ko-fi](https://ko-fi.com/samanhappy) 支持。

### 基础设施赞助商

<a href="https://neon.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://neon.com/badges/open-source/sponsored-by-neon-dark.svg" />
    <img src="https://neon.com/badges/open-source/sponsored-by-neon-light.svg" alt="Sponsored by Neon" height="36" />
  </picture>
</a>
<a href="https://leaflow.net" target="_blank" rel="noopener">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://leaflow.net/badges/sponsored-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://leaflow.net/badges/sponsored-en-light.svg" />
    <img alt="Sponsored by Leaflow" src="https://leaflow.net/badges/sponsored-en-light.svg" height="36" />
  </picture>
</a>

## 致谢

- [AtomGit](https://atomgit.com/samanhappy/mcphub)：为 MCPHub 提供国内代码托管，方便中国大陆用户访问项目。

感谢以下朋友的赞赏：小白、唐秀川、琛、孔、黄祥取、兰军飞、无名之辈、Kyle，以及其他匿名支持者。

## 🌟 Star 历史趋势

[![Star History Chart](https://star-history.dera.page/svg?repos=samanhappy/mcphub&type=Date)](https://star-history.dera.page/#samanhappy/mcphub&Date)

## 📄 许可证

本项目采用 [Apache 2.0 许可证](LICENSE)。
