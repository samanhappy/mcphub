# MCPHub

> MCP サーバーを接続・制御・運用するための、オープンソースでセルフホスト可能な MCP ゲートウェイ／コントロールプレーン。

[![CI](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml/badge.svg)](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@samanhappy/mcphub)](https://www.npmjs.com/package/@samanhappy/mcphub)
[![Docker pulls](https://img.shields.io/docker/pulls/samanhappy/mcphub)](https://hub.docker.com/r/samanhappy/mcphub)
[![License](https://img.shields.io/github/license/samanhappy/mcphub)](LICENSE)
[![Discord](https://img.shields.io/badge/discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/2BJehJZVH5)
[![GitHub stars](https://img.shields.io/github/stars/samanhappy/mcphub?style=social)](https://github.com/samanhappy/mcphub/stargazers)

[English](README.md) | [Français](README.fr.md) | [中文版](README.zh.md) | 日本語 | [Русский](README.ru.md) | [Tiếng Việt](README.vi.md) | [العربية](README.ar.md) | [한국어](README.ko.md) | [Türkçe](README.tr.md)

MCPHub は、AI クライアントと MCP サーバーのあいだに統一されたコントロールポイントを提供します。ローカル／リモートの MCP サーバーを一度つなげば、その機能を安定したエンドポイント経由で整理・ルーティングでき、認証、スコープ付きクレデンシャル、ユーザーごとの表示制御でアクセスを管理し、集約されたログ、アクティビティ追跡、ヘルスモニタリングで全体を運用できます。

Claude Code、Cursor、Cherry Studio、OpenWebUI、その他 MCP 互換アプリケーションなどの MCP クライアントで動作します。

![ダッシュボード プレビュー](assets/dashboard.png)

## 🌐 ウェブサイト、デモ、ドキュメント

- **ウェブサイト**: [mcphub.app](https://www.mcphub.app/)
- **ドキュメント**: [docs.mcphub.app](https://docs.mcphub.app/)
- **デモ環境**: [demo.mcphub.app](https://demo.mcphub.app/)
- **エンタープライズ版**: [MCPHub Enterprise](https://www.mcphub.app/pricing)

## 🚀 機能

### 一度つなげば、どこからでも使える

- **Smart Routing** ⭐ - ベクトル意味検索を使った AI 駆動のツール探索（[詳細](https://docs.mcphub.app/features/smart-routing)）
- **Code Mode** - Smart Routing のオプトイン機能。モデルが書いた短い JavaScript をサンドボックスで実行してツールを検索・呼び出し、最終結果だけを返すことで往復回数とトークンを削減（[詳細](https://docs.mcphub.app/features/code-mode)）
- **統合 MCP ゲートウェイ** - 接続した全サーバーを安定した MCP エンドポイント経由で公開。グループ用・個別サーバー用のルートも含む
- **サーバーエイリアスとルーティング** - エイリアスを定義し、クライアントを全サーバー、特定のグループ、個別サーバー、またはスマートルーティングへ振り分け
- **SSE / Streamable HTTP / stdio 対応** - 対応トランスポートでローカル／リモートの MCP サーバーに接続
- **File Staging** - stdio ツールがクライアントファイルのアップロードコピーを受け取ったり、ハブがワンタイムダウンロードとして提供する結果を書き込んだりできる（[詳細](docs/features/file-staging.mdx)）
- **Skills over MCP** - エンドポイントごとに Agent Skills を公開／一時停止。グループではネイティブの Skills 拡張、MCP ツール、自動互換のいずれかを使用可能（[詳細](docs/features/skills.mdx)）
- **ホットスワップ可能な設定** - ダウンタイムなしでサーバーを追加・削除・更新

### アクセスとクレデンシャルの制御

- **ユーザーごとのクレデンシャル** ⭐ - 個人キーを共有サーバー1台にひも付け、暗号化ストレージと分離された stdio ランタイムで管理（[詳細](docs/features/per-user-credentials.mdx)）
- **認証とアクセス制御** - OAuth 2.0、ベアラーキー、パスキー、サーバー／グループの表示制御でアクセスを管理
- **OAuth 2.0 対応** ⭐ - セキュアな認証のためのクライアント／サーバー両モード（[詳細](https://docs.mcphub.app/features/oauth)）
- **ソーシャルログイン** - Better Auth 連携による GitHub／Google ログイン（Database Mode が必要）
- **サーバーとグループの管理** - サーバーをグループに整理し、表示を管理し、Tool／Prompt／Resource の公開範囲を制御

### 安心の運用

- **ログとオブザーバビリティ** - ツール呼び出しのアクティビティ、リクエストステータス、レイテンシ、サーバーログを確認
- **ヘルスチェック** - 接続の健全性とサーバーステータスを一箇所で監視
- **Web ダッシュボード** - ブラウザからサーバー設定とランタイム運用を管理
- **MCP Apps プロキシ** - 単一サーバールート上のインタラクティブな MCP Apps を透過的に転送（[詳細](https://docs.mcphub.app/features/mcp-apps)）
- **ツール結果の圧縮** - 大きなテキスト形式のツール出力を、クライアントに届く前に透過的に削減
- **Database Mode** - 本番環境向けに設定を PostgreSQL へ保存（[詳細](https://docs.mcphub.app/configuration/database-configuration)）
- **複数レプリカ** - 明示的なセッションアフィニティと再接続境界のもとで PostgreSQL 設定を共有（[デプロイガイド](https://docs.mcphub.app/configuration/replicas)）
- **Docker 対応** - コンテナ化されたセットアップで即デプロイ

## 🔧 クイックスタート

### 前提条件

- **Docker**（推奨）— MCPHub を動かす最速の方法。以下のコマンドはすべて Docker を使う
- **Node.js** `>=22.0.0` と **pnpm** `10.34.9` — ソースから実行する場合、またはローカル開発の場合のみ必要（[ローカル開発](#local-development) を参照）

### Docker で始める

```bash
docker run -p 3000:3000 -v ./data:/app/data samanhappy/mcphub
```

`http://localhost:3000` を開き、ユーザー名 `admin` でログインします。初回起動時に `ADMIN_PASSWORD` 環境変数が設定されていない場合、ランダムなパスワードが生成され、サーバーログに出力されます。

設定、ユーザー、クレデンシャルのひも付けは、デフォルトで `./data` に永続化されます。

自分のサーバーを使いたい場合は、初回起動の前に `data/mcp_settings.json` を作成してください（[設定](#configuration) を参照）。起動後は、ダッシュボードでサーバーを追加するか、既存ファイルを編集して MCPHub を再起動します。

### 設定

初回起動の前に `data/mcp_settings.json` を作成します：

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

📖 OAuth、環境変数など全オプションは [設定ガイド](https://docs.mcphub.app/configuration/mcp-settings) を参照してください。

### Docker デプロイ

コピー＆ペーストできるコマンドは [Docker で始める](#start-with-docker) を参照してください。コンテナを再作成しても設定、ユーザー、クレデンシャルのひも付けが残るよう、`./data` をマウントし続けてください。

`samanhappy/mcphub` として2種類のイメージバリアントが公開されています：

- **`latest`** — デフォルトのイメージ。Node.js/pnpm、Python、uv/uvx、Git、ビルドツールを含む。ほとんどの MCP サーバーをカバー
- **`latest-full`** — 拡張イメージ。Rust ツールチェーン（Cargo/rustc）、Docker Engine、Playwright ブラウザ（Chrome + Firefox、amd64 のみ）を追加。Rust 製サーバーやコンテナ内コンテナのワークフロー向け。ダウンロードサイズは大きめ

ビルドオプションと Docker-in-Docker の設定は [Docker セットアップ](https://docs.mcphub.app/configuration/docker-setup) を参照してください。

### ワンクリックデプロイ

<a href="https://repocloud.io/details/MCPHub/"><img src="https://d16t0pc4846x52.cloudfront.net/deploylobe.svg" alt="Deploy on RepoCloud" height="42"></a>
<a href="https://railway.com/deploy/mcphub"><img src="https://railway.com/button.svg" alt="Deploy on Railway" height="42"></a>

### 個人クレデンシャルを使うデプロイのアップグレード

Database mode では、永続的な `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` または既存のキーファイルが必要です。ローカルキーの自動生成は行われなくなりました。動作中のコンテナを置き換える前に、元のキーをバックアップし、デプロイ用シークレットに同じ値を保持してください。キーを失うと、データベースのバックアップだけでは暗号化されたクレデンシャルを復旧できません。動作中のデプロイと、アップグレード失敗後の復旧については [クレデンシャルキーのアップグレードと復旧ガイド](docs/configuration/credential-key-upgrade.mdx) を参照してください。

### ダッシュボードへのアクセス

`http://localhost:3000` を開きます（ログインの詳細は [Docker で始める](#start-with-docker) を参照）。パスワードを事前に設定することもできます：

```bash
# Docker: set admin password via environment variable
docker run -p 3000:3000 -v ./data:/app/data -e ADMIN_PASSWORD=your-secure-password samanhappy/mcphub
```

> **ヒント：** セキュリティのため、初回ログイン後に管理者パスワードを変更してください。

> **ヘッドレスモード：** `DISABLE_WEB=true` を設定すると、同梱のダッシュボード UI の提供をスキップし、バックエンド／API と MCP エンドポイントのみで MCPHub を実行します。サーバーを `mcp_settings.json` から直接管理したい場合に便利です。

### AI クライアントを接続する

AI クライアント（Claude Desktop、Cursor など）は以下経由で接続します：

```
http://localhost:3000/mcp           # All servers
http://localhost:3000/mcp/{group}   # Specific group
http://localhost:3000/mcp/{server}  # Specific server
http://localhost:3000/mcp/$smart    # Smart routing
http://localhost:3000/mcp/$smart/{group}  # Smart routing within group
```

`SMART_ROUTING_PATH=my_smart` を設定すると、`$` なしで `/mcp/my_smart`（および `/mcp/my_smart/{group}`）を使えます。適用には再起動が必要です。`/mcp/$smart` も引き続きサポートされます。`BASE_PATH` が設定されている場合は `/mcp` の前に含めてください。カスタムセグメントは、既存のサーバー名、グループ名、グループ ID のいずれとも一致してはいけません。

> **セキュリティに関する注意**：MCP エンドポイントは、意図しない公開を防ぐため、デフォルトで認証が必要です。認証なしの MCP アクセスを許可するには、Keys セクションで **Enable Bearer Authentication** を無効にしてください。**Skip Authentication** はダッシュボードのログインにのみ影響します。信頼できる環境でのみ使用してください。

📖 エンドポイントの詳細なドキュメントは [API リファレンス](https://docs.mcphub.app/api-reference) を参照してください。

## 📚 ドキュメント

| トピック                                                                                 | 説明                              |
| ---------------------------------------------------------------------------------------- | --------------------------------- |
| [Quick Start](https://docs.mcphub.app/quickstart)                                        | 5分で始める                       |
| [Configuration](https://docs.mcphub.app/configuration/mcp-settings)                      | MCP サーバーの設定オプション      |
| [Database Mode](https://docs.mcphub.app/configuration/database-configuration)            | 本番向け PostgreSQL セットアップ  |
| [OAuth](https://docs.mcphub.app/features/oauth)                                          | OAuth 2.0 クライアント／サーバーのセットアップ |
| [Smart Routing](https://docs.mcphub.app/features/smart-routing)                          | AI 駆動のツール探索               |
| [Code Mode](https://docs.mcphub.app/features/code-mode)                                  | JS サンドボックスでツールを編成         |
| [MCP Apps](https://docs.mcphub.app/features/mcp-apps)                                    | インタラクティブ Apps の透過プロキシ |
| [CLI Guide](https://docs.mcphub.app/features/cli)                                        | ターミナルからハブを管理・呼び出し |
| [Docker Setup](https://docs.mcphub.app/configuration/docker-setup)                       | Docker デプロイガイド             |

## 🧑‍💻 ローカル開発

```bash
git clone https://github.com/samanhappy/mcphub.git
cd mcphub
pnpm install
pnpm dev
```

ローカル開発では `admin` / `admin123` を使い、書き込み可能な設定のコピーを `data/mcp_settings.dev.json` に保存するため、リポジトリの `mcp_settings.json` にクレデンシャルが含まれない状態を保ちます。

> Windows ユーザーは、バックエンドとフロントエンドを別々に起動してください： `pnpm backend:dev`, `pnpm frontend:dev`

📖 詳細なセットアップ手順は [開発ガイド](https://docs.mcphub.app/development) を参照してください。

## 🔍 技術スタック

- **バックエンド**: Node.js、Express、TypeScript（ESM）
- **フロントエンド**: React、Vite、Tailwind CSS
- **ストレージ**: デフォルトはファイルベースの `mcp_settings.json`。Smart Routing 用に TypeORM + pgvector で PostgreSQL も可
- **認証**: ローカルアカウント向け JWT + bcrypt、任意でパスキー（WebAuthn）。ベアラーキー。組み込み OAuth 2.0 サーバー（`@node-oauth/oauth2-server`）。GitHub/Google ログイン向けに Better Auth（任意）
- **プロトコル**: Model Context Protocol SDK

## 🏢 MCPHub Enterprise

オープンソース版の MCPHub は自由にデプロイして利用できます。管理権限を細かく設定したいチームや、社内の認証基盤と連携したいチーム向けに MCPHub Enterprise を提供しています。

- **ロールベースのアクセス制御（RBAC）** — メンバーの担当業務に応じて管理権限を割り当てます。
- **ID 連携** — トークン交換により、ユーザーに代わって下流サービスにアクセスできます。
- **商用サポート** — 技術サポートや導入についてメンテナーに相談できます。カスタム開発は別途お見積もりします。

[MCPHub Enterprise の詳細を見る →](https://www.mcphub.app/pricing) · [製品ロードマップを見る →](https://www.mcphub.app/roadmap)

## 👥 コントリビューション

コントリビューション歓迎です！議論とサポートは [Discord コミュニティ](https://discord.gg/2BJehJZVH5) をご覧ください。

### Market へのサーバー登録

MCP サーバーを掲載するには、`servers/<server-id>.json` を 1 ファイルだけ追加するプルリクエストを作成してください。[既存の設定](servers/)を参考に、インストールの前提条件、認証方法、料金の有無を明記してください。提出前にリポジトリのルートで `node scripts/validate-servers.js` を実行してください。自動生成される `servers.json` はコミットしないでください。

## ❤️ スポンサー

[![Sponsor samanhappy](https://img.shields.io/badge/Sponsor-samanhappy-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/samanhappy)

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/samanhappy)

中国国内のユーザーは WeChat Pay でも支援できます — [中文版](README.zh.md) を参照してください。

### インフラスポンサー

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

## 謝辞

- [AtomGit](https://atomgit.com/samanhappy/mcphub): 中国で MCPHub をホストし、中国本土のユーザーからプロジェクトへアクセスしやすくしています。

## 🌟 スター履歴

[![Star History Chart](https://star-history.dera.page/svg?repos=samanhappy/mcphub&type=Date)](https://star-history.dera.page/#samanhappy/mcphub&Date)

## 📄 ライセンス

[Apache 2.0 ライセンス](LICENSE) のもとでライセンスされています。
