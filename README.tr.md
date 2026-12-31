# MCPHub

> MCP sunucularını bağlamak, kontrol etmek ve işletmek için açık kaynaklı, kendi sunucunuzda barındırabileceğiniz bir MCP ağ geçidi ve kontrol düzlemi.

[![CI](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml/badge.svg)](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@samanhappy/mcphub)](https://www.npmjs.com/package/@samanhappy/mcphub)
[![Docker pulls](https://img.shields.io/docker/pulls/samanhappy/mcphub)](https://hub.docker.com/r/samanhappy/mcphub)
[![License](https://img.shields.io/github/license/samanhappy/mcphub)](LICENSE)
[![Discord](https://img.shields.io/badge/discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/2BJehJZVH5)
[![GitHub stars](https://img.shields.io/github/stars/samanhappy/mcphub?style=social)](https://github.com/samanhappy/mcphub/stargazers)
[![Enterprise](https://img.shields.io/badge/Enterprise-Early_Access-0f62fe)](https://www.mcphub.app/pricing)

[English](README.md) | [Français](README.fr.md) | [中文版](README.zh.md) | [日本語](README.ja.md) | [Русский](README.ru.md) | [Tiếng Việt](README.vi.md) | [العربية](README.ar.md) | [한국어](README.ko.md) | Türkçe

MCPHub, yapay zeka istemcileri ile MCP sunucuları arasında birleşik bir kontrol noktası sağlar. Yerel ve uzak MCP sunucularını bir kez bağlayın, yeteneklerini kararlı uç noktalar üzerinden düzenleyip yönlendirin, kimlik doğrulama, kapsamlı kimlik bilgileri ve kullanıcı bazlı görünürlük ile erişimi yönetin, tüm sistemi merkezi günlükler, etkinlik takibi ve sağlık izleme ile işletin.

Claude Code, Cursor, Cherry Studio, OpenWebUI ve diğer MCP uyumlu uygulamalarla birlikte çalışır.

![Kontrol Paneli Önizlemesi](assets/dashboard.png)

## 🌐 Web Sitesi, Demo ve Belgeler

- **Web Sitesi**: [mcphub.app](https://www.mcphub.app/)
- **Belgeler**: [docs.mcphub.app](https://docs.mcphub.app/)
- **Demo Ortamı**: [demo.mcphub.app](https://demo.mcphub.app/)
- **Enterprise (Erken Erişim)**: [MCPHub Enterprise](https://www.mcphub.app/pricing): Yönetim düzlemi RBAC, Kimlik Federasyonu (Entra ID, Keycloak, Casdoor), tam kaynak kodu ve süresiz kurum lisansı (tek seferlik $499)

## 🚀 Özellikler

### Bir kez bağla, her yerden sun

- **Akıllı Yönlendirme** ⭐ - Vektör tabanlı anlamsal arama ile yapay zeka destekli araç keşfi ([Daha fazla bilgi](https://docs.mcphub.app/features/smart-routing))
- **Kod Modu** - Akıllı Yönlendirme için isteğe bağlı özellik: model, araçları bir sandbox içinde arayıp çağıran kısa bir JavaScript kodu yazar ve yalnızca nihai sonucu döndürerek gidiş-dönüş sayısını ve token kullanımını azaltır ([Daha fazla bilgi](https://docs.mcphub.app/features/code-mode))
- **Birleşik MCP Ağ Geçidi** - Bağlı tüm sunucuları, gruplar ve tekil sunucular için rotalar da dahil olmak üzere kararlı MCP uç noktaları üzerinden sunar
- **Sunucu Takma Adları ve Yönlendirme** - Takma adlar tanımlayın ve istemcileri tüm sunuculara, belirli gruplara, tekil sunuculara veya akıllı yönlendirmeye bağlayın
- **SSE / Streamable HTTP / stdio Desteği** - Yerel ve uzak MCP sunucularını desteklenen aktarım protokolleri üzerinden bağlayın
- **Dosya Hazırlama (File Staging)** - stdio araçlarının yüklenmiş bir istemci dosyası kopyasını kabul etmesini veya hub'ın tek seferlik indirme olarak sunduğu bir sonuç dosyası yazmasını sağlar ([Daha fazla bilgi](docs/features/file-staging.mdx))
- **Skills over MCP** - Uç nokta bazında Agent Skills yayınlayın veya duraklatın. Gruplar yerel Skills uzantısını, MCP araçlarını veya otomatik uyumluluk modunu kullanabilir ([Daha fazla bilgi](docs/features/skills.mdx))
- **Kesintisiz Yapılandırma Güncelleme** - Kesinti olmadan sunucu ekleyin, kaldırın veya güncelleyin

### Erişim ve kimlik bilgisi kontrolü

- **Kullanıcı Bazlı Kimlik Bilgileri** ⭐ - Kişisel anahtarları şifreli depolama ve yalıtılmış stdio çalışma zamanlarıyla tek bir paylaşımlı sunucuya bağlayın ([Daha fazla bilgi](docs/features/per-user-credentials.mdx))
- **Kimlik Doğrulama ve Erişim Kontrolü** - Erişimi yönetmek için OAuth 2.0, Bearer anahtarları, geçiş anahtarları (passkey) ve sunucu veya grup görünürlük denetimlerini kullanın
- **OAuth 2.0 Desteği** ⭐ - Güvenli kimlik doğrulama için hem istemci hem de sunucu modları ([Daha fazla bilgi](https://docs.mcphub.app/features/oauth))
- **Sosyal Giriş** - Better Auth entegrasyonu ile sorunsuz GitHub ve Google giriş desteği (Veritabanı Modu gerektirir)
- **Sunucu ve Grup Yönetimi** - Sunucuları gruplar halinde düzenleyin, görünürlüğü yönetin ve Araç, İstem ve Kaynak paylaşımını kontrol edin

### Güvenle işletin

- **Günlükler ve Gözlemlenebilirlik** - Araç çağrısı etkinliğini, istek durumunu, gecikmeyi ve sunucu günlüklerini inceleyin
- **Sağlık Kontrolleri** - Bağlantı sağlığını ve sunucu durumunu tek yerden izleyin
- **Web Kontrol Paneli** - Sunucu yapılandırmasını ve çalışma zamanı işlemlerini tarayıcıdan yönetin
- **MCP Apps Proxy** - Tek sunuculu rotalarda etkileşimli MCP Apps uygulamalarını şeffaf şekilde iletin ([Daha fazla bilgi](https://docs.mcphub.app/features/mcp-apps))
- **Araç Sonucu Sıkıştırma** - Büyük metin tabanlı araç çıktılarını istemcilere ulaşmadan önce şeffaf biçimde küçültün
- **Veritabanı Modu** - Üretim ortamları için yapılandırmayı PostgreSQL içinde saklayın ([Daha fazla bilgi](https://docs.mcphub.app/configuration/database-configuration))
- **Çoklu Kopya (Multiple Replicas)** - Açık oturum bağlılığı (session affinity) ve yeniden bağlanma sınırlarıyla PostgreSQL yapılandırmasını paylaşın ([Dağıtım rehberi](https://docs.mcphub.app/configuration/replicas))
- **Docker Hazır** - Konteyner tabanlı kurulumla anında dağıtın

## 🔧 Hızlı Başlangıç

### Ön Koşullar

- **Docker** (önerilen): MCPHub'ı çalıştırmanın en hızlı yoludur; aşağıdaki tüm komutlar Docker kullanır
- **Node.js** `>=22.0.0` ve **pnpm** `10.34.9`: yalnızca kaynak koddan çalıştırmak veya yerel geliştirme yapmak için gereklidir (bkz. [Yerel Geliştirme](#yerel-gelistirme))

<a id="docker-ile-baslatma"></a>

### Docker ile Başlatma

```bash
docker run -p 3000:3000 -v ./data:/app/data samanhappy/mcphub
```

`http://localhost:3000` adresini açın ve `admin` kullanıcı adıyla giriş yapın. İlk başlatmada `ADMIN_PASSWORD` ortam değişkeni ayarlanmamışsa rastgele bir parola oluşturulur ve sunucu günlüklerine yazdırılır.

Ayarlar, kullanıcılar ve kimlik bilgisi bağlantıları varsayılan olarak `./data` dizininde kalıcı olarak saklanır.

Kendi sunucularınızı eklemek ister misiniz? İlk başlatmadan önce `data/mcp_settings.json` dosyasını oluşturun (bkz. [Yapılandırma](#yapilandirma)). Başlattıktan sonra sunucuları kontrol panelinden ekleyebilir veya mevcut dosyayı düzenleyip MCPHub'ı yeniden başlatabilirsiniz.

<a id="yapilandirma"></a>

### Yapılandırma

İlk başlatmadan önce `data/mcp_settings.json` dosyasını oluşturun:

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

📖 OAuth, ortam değişkenleri ve daha fazlasını içeren tüm seçenekler için [Yapılandırma Rehberi](https://docs.mcphub.app/configuration/mcp-settings) sayfasına bakın.

### Docker Dağıtımı

Kopyalayıp çalıştırabileceğiniz komut için [Docker ile Başlatma](#docker-ile-baslatma) bölümüne bakın. Ayarların, kullanıcıların ve kimlik bilgisi bağlantılarının konteyner yeniden oluşturulduğunda korunması için `./data` dizinini bağlı tutun.

`samanhappy/mcphub` altında iki imaj çeşidi yayınlanır:

- **`latest`**: varsayılan imajdır. Node.js/pnpm, Python, uv/uvx, Git ve derleme araçlarını içerir. Çoğu MCP sunucusunu kapsar.
- **`latest-full`**: genişletilmiş imajdır. Rust araç zincirini (Cargo/rustc), Docker Engine'i ve Playwright tarayıcılarını (Chrome + Firefox, yalnızca amd64) ekler. Rust tabanlı sunucular veya konteyner içinde konteyner iş akışları için kullanın. İndirme boyutu daha büyüktür.

Derleme seçenekleri ve Docker-in-Docker yapılandırması için [Docker Kurulumu](https://docs.mcphub.app/configuration/docker-setup) sayfasına bakın.

[Docker Compose ve Caddy ile VPS üzerinde kendi barındırmanız (Simafri rehberi)](https://www.simafri.com/en/guides/self-host-mcphub/): İlk başlatmadan önce `ADMIN_PASSWORD`, `JWT_SECRET` ve `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` değerlerini ayarlayan, Caddy üzerinden HTTPS sunan ve yedekleme ile yükseltme adımlarını kapsayan adım adım rehber.

### Tek Tıkla Dağıtım

<a href="https://repocloud.io/details/MCPHub/"><img src="https://d16t0pc4846x52.cloudfront.net/deploylobe.svg" alt="Deploy on RepoCloud" height="42"></a>
<a href="https://railway.com/deploy/mcphub"><img src="https://railway.com/button.svg" alt="Deploy on Railway" height="42"></a>
<a href="https://console.leaflow.net/?prompt=Deploy%20https%3A%2F%2Fgithub.com%2Fsamanhappy%2Fmcphub%20on%20a%20Leaflow%20cloud%20server%20using%20Docker%20Compose%20with%20samanhappy%2Fmcphub%3Alatest%20on%20port%203000%20and%20pgvector%2Fpgvector%3Apg17%20%28PostgreSQL%2017%20with%20pgvector%29.%20Mount%20persistent%20volumes%20for%20%2Fapp%2Fdata%20and%20%2Fvar%2Flib%2Fpostgresql%2Fdata%2C%20generate%20and%20persist%20strong%20DB_PASSWORD%2C%20ADMIN_PASSWORD%2C%20JWT_SECRET%2C%20and%20a%2032-byte%20base64%20MCPHUB_CREDENTIAL_ENCRYPTION_KEY%20%28openssl%20rand%20-base64%2032%29%2C%20set%20DB_URL%20to%20the%20local%20Postgres%20service%20%28keep%20Postgres%20bound%20to%20internal%20network%20only%29%2C%20serve%20HTTPS%20on%20port%20443%20via%20Caddy%20reverse%20proxy%2C%20and%20verify%20both%20the%20web%20dashboard%20and%20%2Fmcp%20endpoint%20are%20reachable%20over%20HTTPS." target="_blank" rel="noopener"><picture><source media="(prefers-color-scheme: dark)" srcset="https://leaflow.net/badges/deploy-en-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="https://leaflow.net/badges/deploy-en-light.svg" /><img alt="Deploy on Leaflow" src="https://leaflow.net/badges/deploy-en-light.svg" height="42" /></picture></a>

### Kişisel kimlik bilgileri içeren dağıtımları yükseltme

Veritabanı modu, kalıcı bir `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` veya mevcut bir anahtar dosyası gerektirir; artık yerel bir anahtarı otomatik olarak oluşturmaz. Çalışan bir konteyneri değiştirmeden önce orijinal anahtarını yedekleyin ve dağıtım gizli bilgilerinde aynı değeri koruyun. Anahtar kaybolursa yalnızca veritabanı yedeği ile şifrelenmiş kimlik bilgileri kurtarılamaz. Çalışan dağıtımlar ve başarısız bir yükseltme sonrası kurtarma için [Kimlik Bilgisi Anahtarı Yükseltme ve Kurtarma Rehberi](docs/configuration/credential-key-upgrade.mdx) sayfasına bakın.

### Kontrol Paneline Erişim

`http://localhost:3000` adresini açın (giriş bilgileri için bkz. [Docker ile Başlatma](#docker-ile-baslatma)). Parolayı önceden de belirleyebilirsiniz:

```bash
# Docker: yönetici parolasını ortam değişkeni ile ayarlayın
docker run -p 3000:3000 -v ./data:/app/data -e ADMIN_PASSWORD=your-secure-password samanhappy/mcphub
```

> **İpucu:** Güvenlik için ilk girişten sonra yönetici parolasını değiştirin.

> **Başsız (Headless) mod:** Paketlenmiş kontrol paneli arayüzünü sunmayı atlamak ve MCPHub'ı yalnızca arka uç/API ve MCP uç noktalarıyla çalıştırmak için `DISABLE_WEB=true` ayarını yapın. Sunucuları doğrudan `mcp_settings.json` üzerinden yönetmek istediğinizde kullanışlıdır.

### Yapay Zeka İstemcilerini Bağlama

Yapay zeka istemcilerini (Claude Desktop, Cursor vb.) şu adresler üzerinden bağlayın:

```
http://localhost:3000/mcp           # Tüm sunucular
http://localhost:3000/mcp/{group}   # Belirli grup
http://localhost:3000/mcp/{server}  # Belirli sunucu
http://localhost:3000/mcp/$smart    # Akıllı yönlendirme
http://localhost:3000/mcp/$smart/{group}  # Grup içinde akıllı yönlendirme
```

`$` olmadan `/mcp/my_smart` (ve `/mcp/my_smart/{group}`) kullanmak için `SMART_ROUTING_PATH=my_smart` ayarlayın. Uygulamak için yeniden başlatın; `/mcp/$smart` desteklenmeye devam eder. Yapılandırılmışsa `/mcp` öncesine `BASE_PATH` ekleyin. Özel yol parçası mevcut bir sunucu adı, grup adı veya grup kimliği ile çakışmamalıdır.

> **Güvenlik notu**: MCP uç noktaları, yanlışlıkla dışa açılmayı önlemek için varsayılan olarak kimlik doğrulama gerektirir. Kimlik doğrulamasız MCP erişimine izin vermek için Anahtarlar bölümünde **Bearer Kimlik Doğrulamasını Etkinleştir** seçeneğini kapatın. **Kimlik Doğrulamayı Atla** yalnızca kontrol paneli girişini etkiler. Yalnızca güvenilir ortamlarda kullanın.

📖 Ayrıntılı uç nokta belgeleri için [API Referansı](https://docs.mcphub.app/api-reference) sayfasına bakın.

## 📚 Belgeler

| Konu                                                                           | Açıklama                                         |
| ------------------------------------------------------------------------------ | ------------------------------------------------ |
| [Hızlı Başlangıç](https://docs.mcphub.app/quickstart)                          | 5 dakikada başlayın                              |
| [Yapılandırma](https://docs.mcphub.app/configuration/mcp-settings)             | MCP sunucu yapılandırma seçenekleri              |
| [Veritabanı Modu](https://docs.mcphub.app/configuration/database-configuration)| Üretim için PostgreSQL kurulumu                  |
| [OAuth](https://docs.mcphub.app/features/oauth)                                | OAuth 2.0 istemci ve sunucu kurulumu             |
| [Akıllı Yönlendirme](https://docs.mcphub.app/features/smart-routing)           | Yapay zeka destekli araç keşfi                   |
| [Kod Modu](https://docs.mcphub.app/features/code-mode)                         | Araçları JS sandbox içinde orkestre edin         |
| [MCP Apps](https://docs.mcphub.app/features/mcp-apps)                          | Etkileşimli uygulamalar için şeffaf proxy        |
| [CLI Rehberi](https://docs.mcphub.app/features/cli)                            | Hub'ı terminalden yönetin ve çağırın             |
| [Docker Kurulumu](https://docs.mcphub.app/configuration/docker-setup)          | Docker dağıtım rehberi                           |

<a id="yerel-gelistirme"></a>

## 🧑‍💻 Yerel Geliştirme

```bash
git clone https://github.com/samanhappy/mcphub.git
cd mcphub
pnpm install
pnpm dev
```

Yerel geliştirme ortamı `admin` / `admin123` bilgilerini kullanır ve yazılabilir ayar kopyasını `data/mcp_settings.dev.json` dosyasında saklar; böylece depodaki `mcp_settings.json` kimlik bilgisinden arındırılmış kalır.

> Windows kullanıcıları arka ucu ve ön ucu ayrı ayrı başlatmalıdır: `pnpm backend:dev`, `pnpm frontend:dev`

📖 Ayrıntılı kurulum talimatları için [Geliştirme Rehberi](https://docs.mcphub.app/development) sayfasına bakın.

## 🔍 Teknoloji Yığını

- **Arka Uç (Backend)**: Node.js, Express, TypeScript (ESM)
- **Ön Uç (Frontend)**: React, Vite, Tailwind CSS
- **Depolama**: varsayılan olarak dosya tabanlı `mcp_settings.json`; Akıllı Yönlendirme için TypeORM üzerinden pgvector destekli PostgreSQL
- **Kimlik Doğrulama**: yerel hesaplar için JWT + bcrypt ve isteğe bağlı geçiş anahtarları (WebAuthn); Bearer anahtarları; yerleşik OAuth 2.0 sunucusu (`@node-oauth/oauth2-server`); GitHub/Google girişi için isteğe bağlı Better Auth
- **Protokol**: Model Context Protocol SDK

## 🏢 MCPHub Enterprise

MCPHub Community Edition, Apache 2.0 kapsamında ücretsiz ve açık kaynaklı kalmaya devam eder. **MCPHub Enterprise v1.0.0 (Erken Erişim)**, tek bir kurumun kendi sunucularındaki dahili kullanımı için kullanıcı, kurulum veya araç çağrısı sınırı olmaksızın **tek seferlik $499 USD süresiz ticari lisans** ile sunulmaktadır.

- **Yönetim düzlemi RBAC ve özel roller** ([Belgeler](https://docs.mcphub.app/features/rbac)): Tam yönetici yetkisi vermeden MCP grup yönetimi, istem/kaynak/beceri bakımı veya denetim günlüğü erişimini devredin.
- **Kurumsal Kimlik Federasyonu** ([Belgeler](https://docs.mcphub.app/features/identity-federation)): OIDC Grup Eşleme (Microsoft Entra ID referans entegrasyonu) ve OAuth 2.0 Token Exchange (RFC 8693, Keycloak 26.2+ ve Casdoor v4.32+ üzerinde doğrulandı; Microsoft Entra ID OBO Beta aşamasında).
- **Tam kaynak kodu ve özel çoklu mimari imajlar**: Derlenebilir Enterprise kaynak kodu, SBOM ve `SHA256SUMS` içeren özel `linux/amd64` + `linux/arm64` GHCR imajları ve Docker Compose şablonları.
- **Doğrudan geliştirici ekibi erişimi**: Enterprise dağıtımlarında teknik destek (makul erişilebilirlik, SLA yok; OEM, gömülü/SaaS veya özel geliştirme için ayrı koşullar geçerlidir).

[Erken Erişimi İncele ve Satın Al →](https://www.mcphub.app/pricing) · [Enterprise Yol Haritası →](https://www.mcphub.app/roadmap) · [Tasarım Ortağı Programı →](https://www.mcphub.app/pricing/apply) · [Yayın Duyurusu →](https://github.com/samanhappy/mcphub/discussions/1829)

## 👥 Katkıda Bulunma

Katkılarınızı bekliyoruz! Tartışmalar ve destek için [Discord topluluğumuza](https://discord.gg/2BJehJZVH5) katılın.

### Market’e sunucu ekleme

Bir MCP sunucusunu listelemek için yalnızca `servers/<server-id>.json` dosyasını ekleyen bir pull request açın. [Mevcut yapılandırmaları](servers/) örnek alarak kurulum gereksinimlerini, kimlik doğrulama yöntemini ve varsa ücretleri belirtin. Göndermeden önce depo kökünde `node scripts/validate-servers.js` komutunu çalıştırın. Otomatik oluşturulan `servers.json` dosyasını PR’a dahil etmeyin.

## ❤️ Sponsor Olun

[![Sponsor samanhappy](https://img.shields.io/badge/Sponsor-samanhappy-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/samanhappy)

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/samanhappy)

Çin'deki kullanıcılar WeChat Pay üzerinden de destek olabilir; bkz. [中文版](README.zh.md).

### Altyapı Sponsorları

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

## Teşekkürler

- [AtomGit](https://atomgit.com/samanhappy/mcphub): MCPHub'ı Çin'de barındırarak Çin anakarasındaki kullanıcıların projeye daha kolay erişmesini sağlar.

## 🌟 Yıldız Geçmişi

[![Star History Chart](https://star-history.dera.page/svg?repos=samanhappy/mcphub&type=Date)](https://star-history.dera.page/#samanhappy/mcphub&Date)

## 📄 Lisans

[Apache 2.0 Lisansı](LICENSE) altında lisanslanmıştır.
