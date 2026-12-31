# MCPHub

> MCP 서버를 연결하고 제어하며 운영하기 위한 오픈 소스 자체 호스팅 MCP 게이트웨이 겸 컨트롤 플레인입니다.

[![CI](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml/badge.svg)](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@samanhappy/mcphub)](https://www.npmjs.com/package/@samanhappy/mcphub)
[![Docker pulls](https://img.shields.io/docker/pulls/samanhappy/mcphub)](https://hub.docker.com/r/samanhappy/mcphub)
[![License](https://img.shields.io/github/license/samanhappy/mcphub)](LICENSE)
[![Discord](https://img.shields.io/badge/discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/2BJehJZVH5)
[![GitHub stars](https://img.shields.io/github/stars/samanhappy/mcphub?style=social)](https://github.com/samanhappy/mcphub/stargazers)
[![Enterprise](https://img.shields.io/badge/Enterprise-Early_Access-0f62fe)](https://www.mcphub.app/pricing)

[English](README.md) | [Français](README.fr.md) | [中文版](README.zh.md) | [日本語](README.ja.md) | [Русский](README.ru.md) | [Tiếng Việt](README.vi.md) | [العربية](README.ar.md) | 한국어 | [Türkçe](README.tr.md)

MCPHub는 AI 클라이언트와 MCP 서버 사이에 단일 제어 지점을 제공합니다. 로컬 및 원격 MCP 서버를 한 번만 연결하면 안정적인 엔드포인트로 기능을 구성하고 라우팅할 수 있습니다. 인증, 범위가 지정된 자격 증명, 사용자별 공개 범위로 접근을 제어하고, 중앙 집중식 로그, 활동 추적, 상태 모니터링으로 전체를 운영할 수 있습니다.

Claude Code, Cursor, Cherry Studio, OpenWebUI를 비롯한 MCP 호환 애플리케이션과 함께 사용할 수 있습니다.

![대시보드 미리보기](assets/dashboard.ko.png)

## 🌐 웹사이트, 데모 및 문서

- **웹사이트**: [mcphub.app](https://www.mcphub.app/)
- **문서**: [docs.mcphub.app](https://docs.mcphub.app/)
- **데모 환경**: [demo.mcphub.app](https://demo.mcphub.app/)
- **Enterprise(얼리 액세스)**: [MCPHub Enterprise](https://www.mcphub.app/pricing) — 관리 플레인 RBAC, ID 페더레이션(Entra ID, Keycloak, Casdoor), 전체 소스 코드 및 영구 조직 라이선스(일회성 결제 $499)

## 🚀 주요 기능

### 한 번 연결하고 어디서나 제공

- **스마트 라우팅** ⭐ - 벡터 시맨틱 검색을 사용한 AI 기반 도구 탐색([자세히 보기](https://docs.mcphub.app/features/smart-routing))
- **코드 모드** - 스마트 라우팅에서 선택적으로 사용하는 기능으로, 모델이 짧은 JavaScript 코드를 작성해 샌드박스에서 도구를 검색하고 호출한 뒤 최종 결과만 반환하여 왕복 횟수와 토큰을 절감([자세히 보기](https://docs.mcphub.app/features/code-mode))
- **통합 MCP 게이트웨이** - 연결된 모든 서버를 안정적인 MCP 엔드포인트로 제공하며, 그룹 및 개별 서버용 경로도 지원
- **서버 별칭 및 라우팅** - 별칭을 정의하고 클라이언트를 전체 서버, 특정 그룹, 개별 서버 또는 스마트 라우팅으로 연결
- **SSE / Streamable HTTP / stdio 지원** - 지원되는 전송 방식으로 로컬 및 원격 MCP 서버 연결
- **파일 스테이징** - stdio 도구가 업로드된 클라이언트 파일 사본을 입력받거나, 허브가 일회성 다운로드로 제공할 결과 파일을 작성하도록 지원([자세히 보기](docs/features/file-staging.mdx))
- **Skills over MCP** - 엔드포인트별로 Agent Skills를 게시하거나 일시 중지. 그룹에서는 네이티브 Skills 확장, MCP 도구 또는 자동 호환 모드를 사용 가능([자세히 보기](docs/features/skills.mdx))
- **무중단 구성 변경** - 다운타임 없이 서버 추가, 제거, 업데이트

### 접근 및 자격 증명 제어

- **사용자별 자격 증명** ⭐ - 하나의 공유 서버에 개인 키를 연결하고, 암호화된 저장소와 격리된 stdio 런타임을 사용([자세히 보기](docs/features/per-user-credentials.mdx))
- **인증 및 접근 제어** - OAuth 2.0, Bearer 키, 패스키, 서버 및 그룹 공개 범위 설정으로 접근 관리
- **OAuth 2.0 지원** ⭐ - 안전한 인증을 위한 클라이언트 및 서버 모드 모두 지원([자세히 보기](https://docs.mcphub.app/features/oauth))
- **소셜 로그인** - Better Auth 통합을 통한 GitHub 및 Google 로그인 지원(데이터베이스 모드 필요)
- **서버 및 그룹 관리** - 서버를 그룹으로 구성하고 공개 범위와 도구, 프롬프트, 리소스의 노출을 제어

### 안정적인 운영

- **로그 및 관측 가능성** - 도구 호출 활동, 요청 상태, 지연 시간, 서버 로그 확인
- **상태 확인** - 연결 상태와 서버 상태를 한곳에서 모니터링
- **웹 대시보드** - 브라우저에서 서버 구성과 런타임 작업 관리
- **MCP Apps 프록시** - 단일 서버 경로에서 대화형 MCP Apps를 투명하게 전달([자세히 보기](https://docs.mcphub.app/features/mcp-apps))
- **도구 결과 압축** - 큰 텍스트 도구 출력을 클라이언트에 전달하기 전에 투명하게 축소
- **데이터베이스 모드** - 프로덕션 환경을 위해 구성을 PostgreSQL에 저장([자세히 보기](https://docs.mcphub.app/configuration/database-configuration))
- **다중 레플리카** - 명시적인 세션 어피니티와 재연결 경계를 두고 PostgreSQL 구성을 공유([배포 가이드](https://docs.mcphub.app/configuration/replicas))
- **Docker 지원** - 컨테이너 기반 구성으로 즉시 배포

## 🔧 빠른 시작

### 사전 요구 사항

- **Docker**(권장) — MCPHub를 가장 빠르게 실행하는 방법이며, 아래의 명령은 모두 Docker를 사용합니다
- **Node.js** `>=22.0.0` 및 **pnpm** `10.34.9` — 소스에서 실행하거나 로컬에서 개발할 때만 필요합니다([로컬 개발](#로컬-개발) 참조)

### Docker로 시작하기

```bash
docker run -p 3000:3000 -v ./data:/app/data samanhappy/mcphub
```

`http://localhost:3000`을 열고 사용자 이름 `admin`으로 로그인하세요. 처음 실행할 때 `ADMIN_PASSWORD` 환경 변수가 설정되어 있지 않으면 임의의 비밀번호가 생성되어 서버 로그에 출력됩니다.

설정, 사용자, 자격 증명 연결 정보는 기본적으로 `./data`에 유지됩니다.

직접 사용할 서버를 추가하려면 처음 실행하기 전에 `data/mcp_settings.json`을 생성하세요([구성](#구성) 참조). 실행한 뒤에는 대시보드에서 서버를 추가하거나, 기존 파일을 편집하고 MCPHub를 다시 시작하세요.

### 구성

처음 실행하기 전에 `data/mcp_settings.json`을 생성하세요.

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

📖 OAuth, 환경 변수 등을 포함한 전체 옵션은 [구성 가이드](https://docs.mcphub.app/configuration/mcp-settings)를 참조하세요.

### Docker 배포

복사해서 바로 사용할 수 있는 명령은 [Docker로 시작하기](#docker로-시작하기)를 참조하세요. 컨테이너를 다시 생성해도 설정, 사용자, 자격 증명 연결 정보가 유지되도록 `./data`를 계속 마운트하세요.

`samanhappy/mcphub`에는 두 가지 이미지가 게시됩니다.

- **`latest`** — 기본 이미지입니다. Node.js/pnpm, Python, uv/uvx, Git, 빌드 도구를 포함하며 대부분의 MCP 서버를 지원합니다.
- **`latest-full`** — 확장 이미지입니다. Rust 툴체인(Cargo/rustc), Docker Engine, Playwright 브라우저(Chrome + Firefox, amd64 전용)가 추가됩니다. Rust 기반 서버나 컨테이너 안에서 컨테이너를 실행하는 워크플로에 사용하세요. 다운로드 크기가 더 큽니다.

빌드 옵션과 Docker-in-Docker 구성은 [Docker 설정](https://docs.mcphub.app/configuration/docker-setup)을 참조하세요.

[Docker Compose와 Caddy로 VPS에 자체 호스팅하기(Simafri 가이드)](https://www.simafri.com/en/guides/self-host-mcphub/): 처음 시작하기 전에 `ADMIN_PASSWORD`, `JWT_SECRET`, `MCPHUB_CREDENTIAL_ENCRYPTION_KEY`를 설정하고, Caddy로 HTTPS를 제공하며, 백업과 업그레이드까지 다루는 단계별 안내입니다.

### 원클릭 배포

<a href="https://repocloud.io/details/MCPHub/"><img src="https://d16t0pc4846x52.cloudfront.net/deploylobe.svg" alt="Deploy on RepoCloud" height="42"></a>
<a href="https://railway.com/deploy/mcphub"><img src="https://railway.com/button.svg" alt="Deploy on Railway" height="42"></a>
<a href="https://console.leaflow.net/?prompt=Deploy%20https%3A%2F%2Fgithub.com%2Fsamanhappy%2Fmcphub%20on%20a%20Leaflow%20cloud%20server%20using%20Docker%20Compose%20with%20samanhappy%2Fmcphub%3Alatest%20on%20port%203000%20and%20pgvector%2Fpgvector%3Apg17%20%28PostgreSQL%2017%20with%20pgvector%29.%20Mount%20persistent%20volumes%20for%20%2Fapp%2Fdata%20and%20%2Fvar%2Flib%2Fpostgresql%2Fdata%2C%20generate%20and%20persist%20strong%20DB_PASSWORD%2C%20ADMIN_PASSWORD%2C%20JWT_SECRET%2C%20and%20a%2032-byte%20base64%20MCPHUB_CREDENTIAL_ENCRYPTION_KEY%20%28openssl%20rand%20-base64%2032%29%2C%20set%20DB_URL%20to%20the%20local%20Postgres%20service%20%28keep%20Postgres%20bound%20to%20internal%20network%20only%29%2C%20serve%20HTTPS%20on%20port%20443%20via%20Caddy%20reverse%20proxy%2C%20and%20verify%20both%20the%20web%20dashboard%20and%20%2Fmcp%20endpoint%20are%20reachable%20over%20HTTPS." target="_blank" rel="noopener"><picture><source media="(prefers-color-scheme: dark)" srcset="https://leaflow.net/badges/deploy-en-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="https://leaflow.net/badges/deploy-en-light.svg" /><img alt="Deploy on Leaflow" src="https://leaflow.net/badges/deploy-en-light.svg" height="42" /></picture></a>

### 개인 자격 증명을 사용하는 배포 업그레이드

데이터베이스 모드에는 영구적으로 유지되는 `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` 또는 기존 키 파일이 필요하며, 더 이상 로컬 키를 자동으로 생성하지 않습니다. 정상 작동 중인 컨테이너를 교체하기 전에 원래 키를 백업하고 배포 시크릿에 같은 값을 보존하세요. 키를 잃어버리면 데이터베이스 백업만으로는 암호화된 자격 증명을 복구할 수 없습니다. 정상 작동 중인 배포의 업그레이드와 업그레이드 실패 후 복구 방법은 [자격 증명 키 업그레이드 및 복구 가이드](docs/configuration/credential-key-upgrade.mdx)를 참조하세요.

### 대시보드 접속

`http://localhost:3000`을 여세요(로그인 정보는 [Docker로 시작하기](#docker로-시작하기) 참조). 비밀번호를 미리 설정할 수도 있습니다.

```bash
# Docker: 환경 변수로 관리자 비밀번호 설정
docker run -p 3000:3000 -v ./data:/app/data -e ADMIN_PASSWORD=your-secure-password samanhappy/mcphub
```

> **팁:** 보안을 위해 처음 로그인한 후 관리자 비밀번호를 변경하세요.

> **헤드리스 모드:** `DISABLE_WEB=true`로 설정하면 번들된 대시보드 UI를 제공하지 않고 백엔드/API와 MCP 엔드포인트만으로 MCPHub를 실행합니다. `mcp_settings.json`에서 서버를 직접 관리하려는 경우에 유용합니다.

### AI 클라이언트 연결

다음 주소로 AI 클라이언트(Claude Desktop, Cursor 등)를 연결하세요.

```
http://localhost:3000/mcp           # 전체 서버
http://localhost:3000/mcp/{group}   # 특정 그룹
http://localhost:3000/mcp/{server}  # 특정 서버
http://localhost:3000/mcp/$smart    # 스마트 라우팅
http://localhost:3000/mcp/$smart/{group}  # 그룹 내 스마트 라우팅
```

`$` 없이 `/mcp/my_smart`(및 `/mcp/my_smart/{group}`)를 사용하려면 `SMART_ROUTING_PATH=my_smart`로 설정하세요. 다시 시작하면 적용되며 `/mcp/$smart`도 계속 지원됩니다. `BASE_PATH`를 구성한 경우 `/mcp` 앞에 포함하세요. 사용자 지정 세그먼트는 기존 서버 이름, 그룹 이름 또는 그룹 ID와 겹치지 않아야 합니다.

> **보안 참고 사항**: MCP 엔드포인트는 의도치 않은 노출을 막기 위해 기본적으로 인증을 요구합니다. 인증 없는 MCP 접근을 허용하려면 키 섹션에서 **Bearer 인증 활성화**를 비활성화하세요. **인증 건너뛰기**는 대시보드 로그인에만 영향을 줍니다. 신뢰할 수 있는 환경에서만 사용하세요.

📖 자세한 엔드포인트 문서는 [API 레퍼런스](https://docs.mcphub.app/api-reference)를 참조하세요.

## 📚 문서

| 주제 | 설명 |
| --- | --- |
| [빠른 시작](https://docs.mcphub.app/quickstart) | 5분 만에 시작하기 |
| [구성](https://docs.mcphub.app/configuration/mcp-settings) | MCP 서버 구성 옵션 |
| [데이터베이스 모드](https://docs.mcphub.app/configuration/database-configuration) | 프로덕션용 PostgreSQL 설정 |
| [OAuth](https://docs.mcphub.app/features/oauth) | OAuth 2.0 클라이언트 및 서버 설정 |
| [스마트 라우팅](https://docs.mcphub.app/features/smart-routing) | AI 기반 도구 탐색 |
| [코드 모드](https://docs.mcphub.app/features/code-mode) | JS 샌드박스에서 도구 오케스트레이션 |
| [MCP Apps](https://docs.mcphub.app/features/mcp-apps) | 대화형 Apps 투명 프록시 |
| [CLI 가이드](https://docs.mcphub.app/features/cli) | 터미널에서 허브 관리 및 호출 |
| [Docker 설정](https://docs.mcphub.app/configuration/docker-setup) | Docker 배포 가이드 |

<a id="로컬-개발"></a>

## 🧑‍💻 로컬 개발

```bash
git clone https://github.com/samanhappy/mcphub.git
cd mcphub
pnpm install
pnpm dev
```

로컬 개발 환경에서는 `admin` / `admin123`을 사용하고 쓰기 가능한 설정 사본을 `data/mcp_settings.dev.json`에 저장하므로, 저장소의 `mcp_settings.json`에는 자격 증명이 남지 않습니다.

> Windows 사용자는 백엔드와 프런트엔드를 따로 시작하세요: `pnpm backend:dev`, `pnpm frontend:dev`

📖 자세한 설정 방법은 [개발 가이드](https://docs.mcphub.app/development)를 참조하세요.

## 🔍 기술 스택

- **백엔드**: Node.js, Express, TypeScript (ESM)
- **프런트엔드**: React, Vite, Tailwind CSS
- **저장소**: 기본값은 파일 기반 `mcp_settings.json`, 스마트 라우팅에는 TypeORM을 통한 PostgreSQL과 pgvector 사용
- **인증**: 로컬 계정용 JWT + bcrypt와 선택적 패스키(WebAuthn), Bearer 키, 내장 OAuth 2.0 서버(`@node-oauth/oauth2-server`), GitHub/Google 로그인용 선택적 Better Auth
- **프로토콜**: Model Context Protocol SDK

## 🏢 MCPHub Enterprise

MCPHub Community Edition은 앞으로도 Apache 2.0 라이선스의 무료 오픈 소스로 유지됩니다. **MCPHub Enterprise v1.0.0(얼리 액세스)** 은 단일 조직의 내부 자체 호스팅용 **일회성 결제 $499 USD 영구 상용 라이선스**로 지금 이용할 수 있으며, 사용자 수, 인스턴스 수, 도구 호출 수에 제한이 없습니다.

- **관리 플레인 RBAC 및 사용자 지정 역할**([문서](https://docs.mcphub.app/features/rbac)) — 전체 관리자 권한을 부여하지 않고 MCP 그룹 관리, 프롬프트/리소스/스킬 유지 관리 또는 감사 로그 접근 권한을 위임합니다.
- **엔터프라이즈 ID 페더레이션**([문서](https://docs.mcphub.app/features/identity-federation)) — OIDC 그룹 매핑(Microsoft Entra ID 참조 통합) 및 OAuth 2.0 토큰 교환(RFC 8693, Keycloak 26.2+ 및 Casdoor v4.32+에서 검증, Microsoft Entra ID OBO는 베타).
- **전체 소스 및 비공개 멀티 아키텍처 이미지** — 빌드 가능한 Enterprise 소스 코드, SBOM과 `SHA256SUMS`가 포함된 비공개 `linux/amd64` + `linux/arm64` GHCR 이미지, Docker Compose 템플릿을 제공합니다.
- **메인테이너 직접 지원** — Enterprise 배포에 대한 기술 지원을 제공합니다(합리적인 범위의 대응, SLA 없음. OEM, 임베디드/SaaS, 맞춤 개발은 별도 조건 적용).

[얼리 액세스 살펴보기 및 구매 →](https://www.mcphub.app/pricing) · [Enterprise 로드맵 →](https://www.mcphub.app/roadmap) · [디자인 파트너 프로그램 →](https://www.mcphub.app/pricing/apply) · [출시 공지 →](https://github.com/samanhappy/mcphub/discussions/1829)

## 👥 기여하기

기여를 환영합니다! 논의와 지원은 [Discord 커뮤니티](https://discord.gg/2BJehJZVH5)를 이용하세요.

### Market에 서버 등록하기

MCP 서버를 등록하려면 `servers/<server-id>.json` 파일 하나만 추가하는 풀 리퀘스트를 제출하세요. [기존 설정](servers/)을 참고해 설치 요건, 인증 방식, 비용 발생 여부를 명시하세요. 제출 전에 저장소 루트에서 `node scripts/validate-servers.js`를 실행하세요. 자동으로 생성되는 `servers.json`은 커밋하지 마세요.

## ❤️ 후원

[![Sponsor samanhappy](https://img.shields.io/badge/Sponsor-samanhappy-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/samanhappy)

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/samanhappy)

중국 사용자는 WeChat Pay로도 후원할 수 있습니다. [中文版](README.zh.md)을 참조하세요.

### 인프라 후원사

<a href="https://leaflow.net" target="_blank" rel="noopener">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://leaflow.net/badges/sponsored-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://leaflow.net/badges/sponsored-en-light.svg" />
    <img alt="Sponsored by Leaflow" src="https://leaflow.net/badges/sponsored-en-light.svg" height="36" />
  </picture>
</a>

<a href="https://neon.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://neon.com/badges/open-source/sponsored-by-neon-dark.svg" />
    <img src="https://neon.com/badges/open-source/sponsored-by-neon-light.svg" alt="Sponsored by Neon" height="32" />
  </picture>
</a>

## 감사의 말

- [AtomGit](https://atomgit.com/samanhappy/mcphub): 중국 내에서 MCPHub를 호스팅하여 중국 본토 사용자가 프로젝트에 더 쉽게 접근할 수 있도록 지원합니다.

## 🌟 Star 기록

[![Star History Chart](https://star-history.dera.page/svg?repos=samanhappy/mcphub&type=Date)](https://star-history.dera.page/#samanhappy/mcphub&Date)

## 📄 라이선스

[Apache 2.0 라이선스](LICENSE)에 따라 배포됩니다.
