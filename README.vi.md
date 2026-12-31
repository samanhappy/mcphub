# MCPHub

> Cổng MCP (MCP gateway) và mặt phẳng điều khiển mã nguồn mở, tự lưu trữ (self-hosted), dùng để kết nối, kiểm soát và vận hành các máy chủ MCP.

[![CI](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml/badge.svg)](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@samanhappy/mcphub)](https://www.npmjs.com/package/@samanhappy/mcphub)
[![Docker pulls](https://img.shields.io/docker/pulls/samanhappy/mcphub)](https://hub.docker.com/r/samanhappy/mcphub)
[![License](https://img.shields.io/github/license/samanhappy/mcphub)](LICENSE)
[![Discord](https://img.shields.io/badge/discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/2BJehJZVH5)
[![GitHub stars](https://img.shields.io/github/stars/samanhappy/mcphub?style=social)](https://github.com/samanhappy/mcphub/stargazers)
[![Enterprise](https://img.shields.io/badge/Enterprise-Early_Access-0f62fe)](https://www.mcphub.app/pricing)

[English](README.md) | [Français](README.fr.md) | [中文版](README.zh.md) | [日本語](README.ja.md) | [Русский](README.ru.md) | Tiếng Việt | [العربية](README.ar.md) | [한국어](README.ko.md) | [Türkçe](README.tr.md)

MCPHub là điểm kiểm soát thống nhất giữa các AI client và máy chủ MCP. Bạn chỉ cần kết nối các máy chủ MCP cục bộ và từ xa một lần, sau đó tổ chức và định tuyến năng lực của chúng qua các endpoint ổn định, kiểm soát truy cập bằng xác thực, thông tin xác thực có phạm vi giới hạn và quyền hiển thị theo từng người dùng, rồi vận hành mọi thứ với nhật ký tập trung, theo dõi hoạt động và giám sát tình trạng.

MCPHub hoạt động với các MCP client như Claude Code, Cursor, Cherry Studio, OpenWebUI và các ứng dụng tương thích MCP khác.

![Xem trước bảng điều khiển](assets/dashboard.vi.png)

## 🌐 Trang web, bản demo và tài liệu

- **Trang web**: [mcphub.app](https://www.mcphub.app/)
- **Tài liệu**: [docs.mcphub.app](https://docs.mcphub.app/)
- **Môi trường demo**: [demo.mcphub.app](https://demo.mcphub.app/)
- **Enterprise (Early Access)**: [MCPHub Enterprise](https://www.mcphub.app/pricing) — RBAC cho mặt phẳng quản trị, liên kết danh tính (Identity Federation: Entra ID, Keycloak, Casdoor), toàn bộ mã nguồn và giấy phép vĩnh viễn cho tổ chức (trả một lần $499)

## 🚀 Tính năng

### Kết nối một lần, dùng ở mọi nơi

- **Smart Routing (định tuyến thông minh)** ⭐ - Khám phá công cụ bằng AI thông qua tìm kiếm ngữ nghĩa vector ([Tìm hiểu thêm](https://docs.mcphub.app/vi/features/smart-routing))
- **Code Mode** - Tùy chọn bật thêm cho Smart Routing: mô hình viết một đoạn JavaScript ngắn để tìm và gọi công cụ bên trong sandbox, chỉ trả về kết quả cuối cùng, giúp giảm số lượt gọi qua lại và lượng token ([Tìm hiểu thêm](https://docs.mcphub.app/vi/features/code-mode))
- **Cổng MCP hợp nhất** - Cung cấp tất cả máy chủ đã kết nối qua các endpoint MCP ổn định, bao gồm route cho từng nhóm và từng máy chủ
- **Bí danh máy chủ và định tuyến** - Đặt bí danh và định tuyến client đến tất cả máy chủ, một nhóm cụ thể, một máy chủ riêng lẻ hoặc Smart Routing
- **Hỗ trợ SSE / Streamable HTTP / stdio** - Kết nối máy chủ MCP cục bộ và từ xa qua các giao thức truyền tải được hỗ trợ
- **File Staging** - Cho phép công cụ stdio nhận bản sao của tệp do client tải lên, hoặc ghi ra kết quả để hub cung cấp dưới dạng liên kết tải xuống dùng một lần ([Tìm hiểu thêm](docs/vi/features/file-staging.mdx))
- **Skills qua MCP** - Phát hành hoặc tạm dừng Agent Skills theo từng endpoint. Nhóm có thể dùng extension Skills gốc, công cụ MCP hoặc chế độ tương thích tự động ([Tìm hiểu thêm](docs/vi/features/skills.mdx))
- **Cấu hình thay nóng** - Thêm, xóa hoặc cập nhật máy chủ mà không gián đoạn dịch vụ

### Kiểm soát truy cập và thông tin xác thực

- **Thông tin xác thực theo người dùng** ⭐ - Gắn khóa cá nhân vào một máy chủ dùng chung, lưu trữ mã hóa và cô lập runtime stdio cho từng người ([Tìm hiểu thêm](docs/vi/features/per-user-credentials.mdx))
- **Xác thực và kiểm soát truy cập** - Quản lý quyền truy cập bằng OAuth 2.0, bearer key, passkey và tùy chọn hiển thị theo máy chủ hoặc nhóm
- **Hỗ trợ OAuth 2.0** ⭐ - Hỗ trợ cả chế độ client và server để xác thực an toàn ([Tìm hiểu thêm](https://docs.mcphub.app/vi/features/oauth))
- **Đăng nhập mạng xã hội** - Đăng nhập GitHub và Google liền mạch nhờ tích hợp Better Auth (yêu cầu Database Mode)
- **Quản lý máy chủ và nhóm** - Sắp xếp máy chủ thành nhóm, quản lý quyền hiển thị và kiểm soát việc cung cấp Tool, Prompt và Resource

### Vận hành yên tâm

- **Nhật ký và khả năng quan sát** - Xem hoạt động gọi công cụ, trạng thái request, độ trễ và nhật ký máy chủ
- **Kiểm tra tình trạng** - Giám sát tình trạng kết nối và trạng thái máy chủ tại một nơi
- **Bảng điều khiển web** - Quản lý cấu hình máy chủ và vận hành runtime ngay trên trình duyệt
- **Proxy MCP Apps** - Chuyển tiếp trong suốt các MCP App tương tác trên route của từng máy chủ ([Tìm hiểu thêm](https://docs.mcphub.app/vi/features/mcp-apps))
- **Nén kết quả công cụ** - Tự động thu gọn đầu ra văn bản lớn của công cụ trước khi gửi đến client
- **Database Mode** - Lưu cấu hình trong PostgreSQL cho môi trường production ([Tìm hiểu thêm](https://docs.mcphub.app/vi/configuration/database-configuration))
- **Nhiều bản sao (replica)** - Dùng chung cấu hình PostgreSQL với session affinity và ranh giới kết nối lại rõ ràng ([Hướng dẫn triển khai](https://docs.mcphub.app/vi/configuration/replicas))
- **Sẵn sàng cho Docker** - Triển khai ngay với thiết lập container hóa

## 🔧 Bắt đầu nhanh

### Yêu cầu

- **Docker** (khuyến nghị) — cách nhanh nhất để chạy MCPHub; mọi lệnh bên dưới đều dùng Docker
- **Node.js** `>=22.0.0` và **pnpm** `10.34.9` — chỉ cần khi chạy từ mã nguồn hoặc phát triển cục bộ (xem [Phát triển cục bộ](#phát-triển-cục-bộ))

### Khởi chạy bằng Docker

```bash
docker run -p 3000:3000 -v ./data:/app/data samanhappy/mcphub
```

Mở `http://localhost:3000` và đăng nhập với tên người dùng `admin`. Ở lần khởi chạy đầu tiên, nếu chưa đặt biến môi trường `ADMIN_PASSWORD`, hệ thống sẽ tạo một mật khẩu ngẫu nhiên và in ra nhật ký máy chủ.

Theo mặc định, cài đặt, người dùng và các liên kết thông tin xác thực được lưu bền vững trong `./data`.

Muốn dùng máy chủ của riêng bạn? Trước lần khởi chạy đầu tiên, hãy tạo `data/mcp_settings.json` (xem [Cấu hình](#cấu-hình)). Sau khi khởi chạy, bạn có thể thêm máy chủ trong bảng điều khiển, hoặc sửa tệp hiện có rồi khởi động lại MCPHub.

### Cấu hình

Tạo `data/mcp_settings.json` trước lần khởi chạy đầu tiên:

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

📖 Xem [Hướng dẫn cấu hình](https://docs.mcphub.app/vi/configuration/mcp-settings) để biết đầy đủ các tùy chọn, bao gồm OAuth, biến môi trường và nhiều hơn nữa.

### Triển khai bằng Docker

Xem [Khởi chạy bằng Docker](#khởi-chạy-bằng-docker) để lấy lệnh có thể sao chép và chạy ngay. Hãy luôn mount `./data` để cài đặt, người dùng và các liên kết thông tin xác thực không bị mất khi tạo lại container.

Có hai biến thể image được phát hành dưới tên `samanhappy/mcphub`:

- **`latest`** — image mặc định. Bao gồm Node.js/pnpm, Python, uv/uvx, Git và các công cụ build. Đáp ứng hầu hết máy chủ MCP.
- **`latest-full`** — image mở rộng. Bổ sung bộ công cụ Rust (Cargo/rustc), Docker Engine và trình duyệt Playwright (Chrome + Firefox, chỉ hỗ trợ amd64). Dùng image này cho máy chủ viết bằng Rust hoặc quy trình chạy container trong container. Dung lượng tải xuống lớn hơn.

Xem [Thiết lập Docker](https://docs.mcphub.app/vi/configuration/docker-setup) để biết các tùy chọn build và cấu hình Docker-in-Docker.

[Tự lưu trữ trên VPS với Docker Compose và Caddy (hướng dẫn của Simafri)](https://www.simafri.com/en/guides/self-host-mcphub/): hướng dẫn từng bước đặt `ADMIN_PASSWORD`, `JWT_SECRET` và `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` trước lần khởi chạy đầu tiên, phục vụ HTTPS qua Caddy, đồng thời hướng dẫn sao lưu và nâng cấp.

### Triển khai một cú nhấp

<a href="https://repocloud.io/details/MCPHub/"><img src="https://d16t0pc4846x52.cloudfront.net/deploylobe.svg" alt="Deploy on RepoCloud" height="42"></a>
<a href="https://railway.com/deploy/mcphub"><img src="https://railway.com/button.svg" alt="Deploy on Railway" height="42"></a>

### Nâng cấp bản triển khai có thông tin xác thực cá nhân

Database Mode yêu cầu một `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` cố định hoặc một tệp khóa đã có; hệ thống không còn tự động tạo khóa cục bộ. Trước khi thay thế một container đang chạy, hãy sao lưu khóa gốc của nó và giữ nguyên giá trị đó trong secret của bản triển khai. Chỉ sao lưu cơ sở dữ liệu thì không thể khôi phục thông tin xác thực đã mã hóa nếu mất khóa. Xem [Hướng dẫn nâng cấp và khôi phục khóa thông tin xác thực](docs/vi/configuration/credential-key-upgrade.mdx) cho các bản triển khai đang chạy và cách khôi phục sau khi nâng cấp thất bại.

### Truy cập bảng điều khiển

Mở `http://localhost:3000` (xem [Khởi chạy bằng Docker](#khởi-chạy-bằng-docker) để biết thông tin đăng nhập). Bạn cũng có thể đặt trước mật khẩu:

```bash
# Docker: đặt mật khẩu admin qua biến môi trường
docker run -p 3000:3000 -v ./data:/app/data -e ADMIN_PASSWORD=your-secure-password samanhappy/mcphub
```

> **Mẹo:** Hãy đổi mật khẩu admin sau lần đăng nhập đầu tiên để đảm bảo an toàn.

> **Chế độ headless:** Đặt `DISABLE_WEB=true` để không phục vụ giao diện bảng điều khiển đi kèm, chỉ chạy MCPHub với backend/API và các endpoint MCP. Chế độ này hữu ích khi bạn muốn quản lý máy chủ trực tiếp từ `mcp_settings.json`.

### Kết nối AI client

Kết nối AI client (Claude Desktop, Cursor, v.v.) qua:

```
http://localhost:3000/mcp           # Tất cả máy chủ
http://localhost:3000/mcp/{group}   # Một nhóm cụ thể
http://localhost:3000/mcp/{server}  # Một máy chủ cụ thể
http://localhost:3000/mcp/$smart    # Smart Routing
http://localhost:3000/mcp/$smart/{group}  # Smart Routing trong một nhóm
```

Đặt `SMART_ROUTING_PATH=my_smart` để dùng `/mcp/my_smart` (và `/mcp/my_smart/{group}`) mà không cần ký tự `$`. Khởi động lại để áp dụng; `/mcp/$smart` vẫn tiếp tục được hỗ trợ. Nếu đã cấu hình `BASE_PATH`, hãy thêm nó vào trước `/mcp`. Đoạn đường dẫn tùy chỉnh không được trùng với tên máy chủ, tên nhóm hoặc ID nhóm đã có.

> **Lưu ý bảo mật**: Theo mặc định, endpoint MCP yêu cầu xác thực để tránh vô tình bị lộ ra ngoài. Để cho phép truy cập MCP không cần xác thực, hãy tắt **Enable Bearer Authentication** trong mục Keys. **Skip Authentication** chỉ ảnh hưởng đến việc đăng nhập bảng điều khiển. Chỉ dùng trong môi trường tin cậy.

📖 Xem [Tài liệu API](https://docs.mcphub.app/vi/api-reference) để biết chi tiết về các endpoint.

## 📚 Tài liệu

| Chủ đề                                                                         | Mô tả                                       |
| ------------------------------------------------------------------------------ | ------------------------------------------- |
| [Bắt đầu nhanh](https://docs.mcphub.app/vi/quickstart)                           | Bắt đầu trong 5 phút                        |
| [Cấu hình](https://docs.mcphub.app/vi/configuration/mcp-settings)                | Tùy chọn cấu hình máy chủ MCP               |
| [Database Mode](https://docs.mcphub.app/vi/configuration/database-configuration) | Thiết lập PostgreSQL cho production         |
| [OAuth](https://docs.mcphub.app/vi/features/oauth)                               | Thiết lập OAuth 2.0 client và server        |
| [Smart Routing](https://docs.mcphub.app/vi/features/smart-routing)               | Khám phá công cụ bằng AI                    |
| [Code Mode](https://docs.mcphub.app/vi/features/code-mode)                       | Điều phối công cụ trong sandbox JS          |
| [MCP Apps](https://docs.mcphub.app/vi/features/mcp-apps)                         | Proxy trong suốt cho ứng dụng tương tác     |
| [Hướng dẫn CLI](https://docs.mcphub.app/vi/features/cli)                         | Quản lý và gọi hub từ terminal              |
| [Thiết lập Docker](https://docs.mcphub.app/vi/configuration/docker-setup)        | Hướng dẫn triển khai bằng Docker            |

## Phát triển cục bộ

```bash
git clone https://github.com/samanhappy/mcphub.git
cd mcphub
pnpm install
pnpm dev
```

Môi trường phát triển cục bộ dùng tài khoản `admin` / `admin123` và lưu bản sao cài đặt có thể ghi tại `data/mcp_settings.dev.json`, nhờ đó `mcp_settings.json` trong repository không chứa thông tin xác thực.

> Người dùng Windows cần khởi chạy backend và frontend riêng: `pnpm backend:dev`, `pnpm frontend:dev`

📖 Xem [Hướng dẫn phát triển](https://docs.mcphub.app/vi/development) để biết chi tiết cách thiết lập.

## 🔍 Công nghệ sử dụng

- **Backend**: Node.js, Express, TypeScript (ESM)
- **Frontend**: React, Vite, Tailwind CSS
- **Lưu trữ**: mặc định dùng tệp `mcp_settings.json`; PostgreSQL qua TypeORM kèm pgvector cho Smart Routing
- **Xác thực**: JWT + bcrypt cho tài khoản cục bộ, tùy chọn passkey (WebAuthn); bearer key; máy chủ OAuth 2.0 tích hợp sẵn (`@node-oauth/oauth2-server`); tùy chọn Better Auth cho đăng nhập GitHub/Google
- **Giao thức**: Model Context Protocol SDK

## 🏢 MCPHub Enterprise

MCPHub Community Edition vẫn miễn phí và mã nguồn mở theo giấy phép Apache 2.0. **MCPHub Enterprise v1.0.0 (Early Access)** hiện đã có với **giấy phép thương mại vĩnh viễn, trả một lần 499 USD** cho việc tự lưu trữ và sử dụng nội bộ của một tổ chức — không giới hạn số người dùng, số instance hay số lượt gọi công cụ.

- **RBAC cho mặt phẳng quản trị và vai trò tùy chỉnh** ([Tài liệu](https://docs.mcphub.app/vi/features/rbac)) — Ủy quyền quản lý nhóm MCP, bảo trì prompt/resource/skill hoặc quyền xem nhật ký kiểm toán mà không cần cấp toàn quyền admin.
- **Liên kết danh tính doanh nghiệp (Enterprise Identity Federation)** ([Tài liệu](https://docs.mcphub.app/vi/features/identity-federation)) — Ánh xạ nhóm OIDC (tích hợp tham chiếu với Microsoft Entra ID) và OAuth 2.0 Token Exchange (RFC 8693, đã kiểm chứng trên Keycloak 26.2+ và Casdoor v4.32+; Microsoft Entra ID OBO ở giai đoạn Beta).
- **Toàn bộ mã nguồn và image đa kiến trúc riêng** — Mã nguồn Enterprise có thể tự build, image GHCR riêng cho `linux/amd64` + `linux/arm64` kèm SBOM và `SHA256SUMS`, cùng các mẫu Docker Compose.
- **Liên hệ trực tiếp với người duy trì dự án** — Hỗ trợ kỹ thuật cho các bản triển khai Enterprise (trong mức khả dụng hợp lý, không có SLA; điều khoản riêng cho OEM, nhúng/SaaS hoặc phát triển theo yêu cầu).

[Tìm hiểu và mua Early Access →](https://www.mcphub.app/pricing) · [Lộ trình Enterprise →](https://www.mcphub.app/roadmap) · [Chương trình Design Partner →](https://www.mcphub.app/pricing/apply) · [Thông báo ra mắt →](https://github.com/samanhappy/mcphub/discussions/1829)

## 👥 Đóng góp

Mọi đóng góp đều được hoan nghênh! Tham gia [cộng đồng Discord](https://discord.gg/2BJehJZVH5) của chúng tôi để thảo luận và nhận hỗ trợ.

### Thêm máy chủ vào Market

Để đưa máy chủ MCP vào danh mục, hãy mở một pull request chỉ thêm một tệp `servers/<server-id>.json`. Tham khảo [các cấu hình hiện có](servers/) và nêu rõ yêu cầu cài đặt, phương thức xác thực và chi phí nếu có. Trước khi gửi, hãy chạy `node scripts/validate-servers.js` tại thư mục gốc của kho mã. Không đưa tệp `servers.json` được tạo tự động vào PR.

## ❤️ Tài trợ

[![Sponsor samanhappy](https://img.shields.io/badge/Sponsor-samanhappy-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/samanhappy)

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/samanhappy)

Người dùng tại Trung Quốc cũng có thể ủng hộ qua WeChat Pay — xem [中文版](README.zh.md).

### Nhà tài trợ cơ sở hạ tầng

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

## Lời cảm ơn

- [AtomGit](https://atomgit.com/samanhappy/mcphub): Lưu trữ MCPHub tại Trung Quốc, giúp người dùng ở Trung Quốc đại lục truy cập dự án dễ dàng hơn.

## 🌟 Lịch sử sao

[![Star History Chart](https://star-history.dera.page/svg?repos=samanhappy/mcphub&type=Date)](https://star-history.dera.page/#samanhappy/mcphub&Date)

## 📄 Giấy phép

Phát hành theo [Giấy phép Apache 2.0](LICENSE).
