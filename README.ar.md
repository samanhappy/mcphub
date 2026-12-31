# MCPHub

> بوابة MCP مفتوحة المصدر وقابلة للاستضافة الذاتية، تعمل كمستوى تحكم (control plane) لربط خوادم MCP والتحكم فيها وتشغيلها.

[![CI](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml/badge.svg)](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@samanhappy/mcphub)](https://www.npmjs.com/package/@samanhappy/mcphub)
[![Docker pulls](https://img.shields.io/docker/pulls/samanhappy/mcphub)](https://hub.docker.com/r/samanhappy/mcphub)
[![License](https://img.shields.io/github/license/samanhappy/mcphub)](LICENSE)
[![Discord](https://img.shields.io/badge/discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/2BJehJZVH5)
[![GitHub stars](https://img.shields.io/github/stars/samanhappy/mcphub?style=social)](https://github.com/samanhappy/mcphub/stargazers)
[![Enterprise](https://img.shields.io/badge/Enterprise-Early_Access-0f62fe)](https://www.mcphub.app/pricing)

[English](README.md) | [Français](README.fr.md) | [中文版](README.zh.md) | [日本語](README.ja.md) | [Русский](README.ru.md) | [Tiếng Việt](README.vi.md) | العربية | [한국어](README.ko.md) | [Türkçe](README.tr.md)

توفر MCPHub نقطة تحكم موحدة بين عملاء الذكاء الاصطناعي وخوادم MCP. اربط خوادم MCP المحلية والبعيدة مرة واحدة، ونظّم قدراتها ووجّهها عبر نقاط نهاية مستقرة، وتحكم في الوصول عبر المصادقة وبيانات الاعتماد المحددة النطاق والظهور لكل مستخدم، وشغّل كل شيء عبر سجلات مركزية وتتبع نشاط ومراقبة صحة النظام.

تعمل مع عملاء MCP مثل Claude Code، Cursor، Cherry Studio، OpenWebUI، وتطبيقات أخرى متوافقة مع MCP.

![Dashboard Preview](assets/dashboard.png)

## 🌐 الموقع، العرض التوضيحي والوثائق

- **الموقع**: [mcphub.app](https://www.mcphub.app/)
- **الوثائق**: [docs.mcphub.app](https://docs.mcphub.app/)
- **بيئة العرض التوضيحي**: [demo.mcphub.app](https://demo.mcphub.app/)
- **الشركات (وصول مبكر)**: [MCPHub Enterprise](https://www.mcphub.app/pricing) — صلاحيات إدارة مبنية على الأدوار (RBAC)، توحيد الهوية (Identity Federation) (Entra ID، Keycloak، Casdoor)، المصدر الكامل مع ترخيص دائم للمؤسسة (499 دولاراً أمريكياً (USD) لمرة واحدة)

## 🚀 الميزات

### اربط مرة واحدة، اعرض في كل مكان

- **Smart Routing** ⭐ - اكتشاف أدوات مدعوم بالذكاء الاصطناعي باستخدام البحث الدلالي المتجهي ([اعرف المزيد](https://docs.mcphub.app/features/smart-routing))
- **Code Mode** - تفعيل اختياري لـ Smart Routing: يكتب النموذج مقتطفاً قصيراً بلغة JavaScript يبحث عن الأدوات ويستدعيها داخل بيئة معزولة (sandbox) ويعيد النتيجة النهائية فقط، مما يقلل من عدد الطلبات المتبادلة واستهلاك الرموز (tokens) ([اعرف المزيد](https://docs.mcphub.app/features/code-mode))
- **بوابة MCP موحدة** - اعرض جميع الخوادم المتصلة عبر نقاط نهاية MCP مستقرة، بما في ذلك المسارات للمجموعات والخوادم الفردية
- **أسماء مستعارة للخوادم والتوجيه** - عرّف أسماء مستعارة ووجّه العملاء إلى جميع الخوادم، أو مجموعات محددة، أو خوادم فردية، أو التوجيه الذكي
- **دعم SSE / Streamable HTTP / stdio** - اربط خوادم MCP المحلية والبعيدة عبر وسائل النقل المدعومة
- **تجهيز الملفات** - اسمح لأدوات stdio بقبول نسخة مرفوعة من ملف العميل أو كتابة نتيجة يقدّمها المركز كتنزيل لمرة واحدة ([اعرف المزيد](docs/features/file-staging.mdx))
- **المهارات عبر MCP** - انشر أو أوقف مهارات الوكلاء (Agent Skills) حسب نقطة النهاية. يمكن للمجموعات استخدام امتداد المهارات الأصلي، أو أدوات MCP، أو التوافق التلقائي ([اعرف المزيد](docs/features/skills.mdx))
- **إعدادات قابلة للتبديل الساخن** - أضف أو أزل أو حدّث الخوادم دون توقف في الخدمة

### تحكم في الوصول وبيانات الاعتماد

- **بيانات اعتماد لكل مستخدم** ⭐ - اربط المفاتيح الشخصية بخادم مشترك واحد، مع تخزين مشفّر وتشغيلات stdio معزولة ([اعرف المزيد](docs/features/per-user-credentials.mdx))
- **المصادقة والتحكم في الوصول** - استخدم OAuth 2.0، المفاتيح الحاملة (bearer keys)، مفاتيح المرور (passkeys)، والتحكم في ظهور الخوادم أو المجموعات لإدارة الوصول
- **دعم OAuth 2.0** ⭐ - وضعَي العميل والخادم للمصادقة الآمنة ([اعرف المزيد](https://docs.mcphub.app/features/oauth))
- **تسجيل الدخول الاجتماعي** - دعم سلس لتسجيل الدخول عبر GitHub و Google مع تكامل Better Auth (يتطلب وضع قاعدة البيانات)
- **إدارة الخوادم والمجموعات** - نظّم الخوادم في مجموعات، وأدر الظهور، وتحكم في كشف الأدوات (Tools)، والموجِّهات (Prompts)، والموارد (Resources)

### شغّل بثقة

- **السجلات والمراقبة** - افحص نشاط استدعاء الأدوات، وحالة الطلبات، وزمن الاستجابة، وسجلات الخوادم
- **فحوصات الصحة** - راقب صحة الاتصال وحالة الخوادم من مكان واحد
- **لوحة تحكم ويب** - أدر إعدادات الخادم والعمليات التشغيلية من المتصفح
- **وكيل تطبيقات MCP** - مرّر تطبيقات MCP التفاعلية بشفافية عبر مسارات الخادم الواحد ([اعرف المزيد](https://docs.mcphub.app/features/mcp-apps))
- **ضغط نتائج الأدوات** - قلل بشكل شفاف من مخرجات الأدوات النصية الكبيرة قبل وصولها إلى العملاء
- **وضع قاعدة البيانات** - خزّن الإعدادات في PostgreSQL للبيئات الإنتاجية ([اعرف المزيد](https://docs.mcphub.app/configuration/database-configuration))
- **نسخ متعددة** - شارك إعدادات PostgreSQL مع ارتباط جلسة صريح وحدود إعادة اتصال ([دليل النشر](https://docs.mcphub.app/configuration/replicas))
- **جاهز لـ Docker** - انشر فوراً بإعداد حاويات

## 🔧 البدء السريع

### المتطلبات

- **Docker** (موصى به) — أسرع طريقة لتشغيل MCPHub؛ جميع الأوامر أدناه تستخدمه
- **Node.js** `>=22.0.0` و **pnpm** `10.34.9` — مطلوبة فقط للتشغيل من المصدر أو التطوير محلياً (انظر [التطوير المحلي](#%E2%80%8D-التطوير-المحلي))

### البدء باستخدام Docker

```bash
docker run -p 3000:3000 -v ./data:/app/data samanhappy/mcphub
```

افتح `http://localhost:3000` وسجّل الدخول باسم المستخدم `admin`. عند الإقلاع الأول، إذا لم يتم تعيين متغير البيئة `ADMIN_PASSWORD`، يتم توليد كلمة مرور عشوائية وطباعتها في سجلات الخادم.

تُحفظ الإعدادات، والمستخدمون، وارتباطات بيانات الاعتماد في `./data` افتراضياً.

هل تريد خوادمك الخاصة؟ قبل الإقلاع الأول، أنشئ `data/mcp_settings.json` (انظر [الإعدادات](#الإعدادات)). بعد الإقلاع، أضف الخوادم من لوحة التحكم أو عدّل الملف الموجود وأعد تشغيل MCPHub.

### الإعدادات

أنشئ `data/mcp_settings.json` قبل الإقلاع الأول:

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

📖 راجع [دليل الإعدادات](https://docs.mcphub.app/configuration/mcp-settings) للخيارات الكاملة بما في ذلك OAuth، متغيرات البيئة، والمزيد.

### النشر باستخدام Docker

انظر [البدء باستخدام Docker](#البدء-باستخدام-docker) لأمر النسخ واللصق. حافظ على تركيب `./data` حتى تبقى الإعدادات، والمستخدمون، وارتباطات بيانات الاعتماد بعد إعادة إنشاء الحاوية.

يتم نشر نسختين من الصورة تحت `samanhappy/mcphub`:

- **`latest`** — الصورة الافتراضية. تتضمن Node.js/pnpm، Python، uv/uvx، Git، وأدوات البناء. تغطي معظم خوادم MCP.
- **`latest-full`** — الصورة الموسعة. تضيف سلسلة أدوات Rust (Cargo/rustc)، محرك Docker، ومتصفحات Playwright (Chrome + Firefox، amd64 فقط). استخدم هذه للخوادم المبنية على Rust أو سير عمل الحاويات داخل الحاويات. حجم التحميل أكبر.

انظر [إعداد Docker](https://docs.mcphub.app/configuration/docker-setup) لخيارات البناء وإعداد Docker-in-Docker.

[استضافة ذاتية على VPS باستخدام Docker Compose و Caddy (دليل Simafri)](https://www.simafri.com/en/guides/self-host-mcphub/): شرح خطوة بخطوة يضبط `ADMIN_PASSWORD`، `JWT_SECRET` و `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` قبل البدء الأول، يقدّم HTTPS عبر Caddy، ويغطي النسخ الاحتياطي والترقيات.

### النشر بنقرة واحدة

<a href="https://repocloud.io/details/MCPHub/"><img src="https://d16t0pc4846x52.cloudfront.net/deploylobe.svg" alt="Deploy on RepoCloud" height="42"></a>
<a href="https://railway.com/deploy/mcphub"><img src="https://railway.com/button.svg" alt="Deploy on Railway" height="42"></a>
<a href="https://console.leaflow.net/?prompt=Deploy%20https%3A%2F%2Fgithub.com%2Fsamanhappy%2Fmcphub%20on%20a%20Leaflow%20cloud%20server%20using%20Docker%20Compose%20with%20samanhappy%2Fmcphub%3Alatest%20on%20port%203000%20and%20pgvector%2Fpgvector%3Apg17%20%28PostgreSQL%2017%20with%20pgvector%29.%20Mount%20persistent%20volumes%20for%20%2Fapp%2Fdata%20and%20%2Fvar%2Flib%2Fpostgresql%2Fdata%2C%20generate%20and%20persist%20strong%20DB_PASSWORD%2C%20ADMIN_PASSWORD%2C%20JWT_SECRET%2C%20and%20a%2032-byte%20base64%20MCPHUB_CREDENTIAL_ENCRYPTION_KEY%20%28openssl%20rand%20-base64%2032%29%2C%20set%20DB_URL%20to%20the%20local%20Postgres%20service%20%28keep%20Postgres%20bound%20to%20internal%20network%20only%29%2C%20serve%20HTTPS%20on%20port%20443%20via%20Caddy%20reverse%20proxy%2C%20and%20verify%20both%20the%20web%20dashboard%20and%20%2Fmcp%20endpoint%20are%20reachable%20over%20HTTPS." target="_blank" rel="noopener"><picture><source media="(prefers-color-scheme: dark)" srcset="https://leaflow.net/badges/deploy-en-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="https://leaflow.net/badges/deploy-en-light.svg" /><img alt="Deploy on Leaflow" src="https://leaflow.net/badges/deploy-en-light.svg" height="42" /></picture></a>

### ترقية النشر مع بيانات الاعتماد الشخصية

يتطلب وضع قاعدة البيانات مفتاح `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` دائم أو ملف مفتاح موجود؛ لم يعد يولّد مفتاحاً محلياً تلقائياً. قبل استبدال حاوية تعمل، احتفظ بنسخة احتياطية من مفتاحها الأصلي وحافظ على نفس القيمة في أسرار النشر. النسخ الاحتياطي لقاعدة البيانات وحده لا يمكنه استعادة بيانات الاعتماد المشفرة إذا فُقد المفتاح. راجع [دليل ترقية واستعادة مفتاح بيانات الاعتماد](docs/configuration/credential-key-upgrade.mdx) للنشر العامل والاستعادة بعد فشل الترقية.

### الوصول إلى لوحة التحكم

افتح `http://localhost:3000` (انظر [البدء باستخدام Docker](#البدء-باستخدام-docker) لتفاصيل تسجيل الدخول). يمكنك أيضاً ضبط كلمة المرور مسبقاً:

```bash
# Docker: set admin password via environment variable
docker run -p 3000:3000 -v ./data:/app/data -e ADMIN_PASSWORD=your-secure-password samanhappy/mcphub
```

> **نصيحة:** غيّر كلمة مرور المسؤول بعد تسجيل الدخول الأول لأسباب أمنية.

> **الوضع بدون واجهة (Headless mode):** اضبط `DISABLE_WEB=true` لتخطي خدمة واجهة لوحة التحكم المدمجة وتشغيل MCPHub بالخادم/واجهة برمجة التطبيقات ونقاط نهاية MCP فقط. هذا مفيد عندما تريد إدارة الخوادم مباشرة من `mcp_settings.json`.

### ربط عملاء الذكاء الاصطناعي

اربط عملاء الذكاء الاصطناعي (Claude Desktop، Cursor، إلخ) عبر:

```
http://localhost:3000/mcp           # All servers
http://localhost:3000/mcp/{group}   # Specific group
http://localhost:3000/mcp/{server}  # Specific server
http://localhost:3000/mcp/$smart    # Smart routing
http://localhost:3000/mcp/$smart/{group}  # Smart routing within group
```

اضبط `SMART_ROUTING_PATH=my_smart` لاستخدام `/mcp/my_smart` (و `/mcp/my_smart/{group}`) بدون `$`. أعد التشغيل للتطبيق؛ `/mcp/$smart` لا يزال مدعوماً. شمل `BASE_PATH` قبل `/mcp` عند توفّره. يجب ألا يطابق المقطع المخصص اسم خادم موجود، أو اسم مجموعة، أو معرّف مجموعة.

> **ملاحظة أمنية**: تتطلب نقاط نهاية MCP المصادقة افتراضياً لمنع التعرض العرضي. للسماح بالوصول إلى MCP دون مصادقة، عطّل **Enable Bearer Authentication** في قسم المفاتيح. **Skip Authentication** يؤثر فقط على تسجيل الدخول للوحة التحكم. استخدمه فقط في البيئات الموثوقة.

📖 راجع [مرجع API](https://docs.mcphub.app/api-reference) لوثائق مفصلة للنقاط النهائية.

## 📚 الوثائق

| الموضوع                                                                          | الوصف                       |
| ------------------------------------------------------------------------------ | --------------------------------- |
| [البدء السريع](https://docs.mcphub.app/quickstart)                             | ابدأ في 5 دقائق          |
| [الإعدادات](https://docs.mcphub.app/configuration/mcp-settings)           | خيارات إعداد خادم MCP  |
| [وضع قاعدة البيانات](https://docs.mcphub.app/configuration/database-configuration) | إعداد PostgreSQL للإنتاج   |
| [OAuth](https://docs.mcphub.app/features/oauth)                               | إعداد عميل وخادم OAuth 2.0 |
| [Smart Routing](https://docs.mcphub.app/features/smart-routing)               | اكتشاف أدوات مدعوم بالذكاء الاصطناعي         |
| [Code Mode](https://docs.mcphub.app/features/code-mode)                       | تنسيق الأدوات في بيئة معزولة JS |
| [تطبيقات MCP](https://docs.mcphub.app/features/mcp-apps)                         | وكيل شفاف للتطبيقات التفاعلية |
| [دليل CLI](https://docs.mcphub.app/features/cli)                             | أدر واستدعِ المركز من الطرفية |
| [إعداد Docker](https://docs.mcphub.app/configuration/docker-setup)            | دليل نشر Docker           |

## 🧑‍💻 التطوير المحلي

```bash
git clone https://github.com/samanhappy/mcphub.git
cd mcphub
pnpm install
pnpm dev
```

يستخدم التطوير المحلي `admin` / `admin123` ويخزن نسخة الإعدادات القابلة للكتابة في `data/mcp_settings.dev.json`، بحيث يبقى `mcp_settings.json` في المستودع خالياً من بيانات الاعتماد.

> لمستخدمي Windows، ابدأ الخادم والواجهة الأمامية بشكل منفصل: `pnpm backend:dev`، `pnpm frontend:dev`

📖 راجع [دليل التطوير](https://docs.mcphub.app/development) لتعليمات الإعداد التفصيلية.

## 🔍 البنية التقنية

- **الخادم**: Node.js، Express، TypeScript (ESM)
- **الواجهة الأمامية**: React، Vite، Tailwind CSS
- **التخزين**: `mcp_settings.json` قائم على الملفات افتراضياً؛ PostgreSQL عبر TypeORM مع pgvector لـ Smart Routing
- **المصادقة**: JWT + bcrypt للحسابات المحلية، مع مفاتيح مرور اختيارية (WebAuthn)؛ مفاتيح حاملة؛ خادم OAuth 2.0 مدمج (`@node-oauth/oauth2-server`)؛ Better Auth اختياري لتسجيل الدخول عبر GitHub/Google
- **البروتوكول**: SDK بروتوكول سياق النموذج (Model Context Protocol)

## 🏢 MCPHub للشركات

تبقى النسخة المجتمعية من MCPHub مجانية ومفتوحة المصدر تحت رخصة Apache 2.0. **MCPHub Enterprise v1.0.0 (وصول مبكر)** متاحة الآن كـ **ترخيص تجاري دائم لمرة واحدة بقيمة 499 دولاراً أمريكياً (USD)** للاستخدام الداخلي المستضاف ذاتياً لمنظمة واحدة — دون حدود لكل مقعد، أو نسخة، أو استدعاء أداة.

- **صلاحيات إدارة مبنية على الأدوار (RBAC) وأدوار مخصصة** ([الوثائق](https://docs.mcphub.app/features/rbac)) — فوّض إدارة مجموعات MCP، أو صيانة الموجِّهات/الموارد/المهارات، أو الوصول إلى سجلات التدقيق دون منح صلاحيات مسؤول كاملة.
- **اندماج هوية الشركات** ([الوثائق](https://docs.mcphub.app/features/identity-federation)) — تعيين مجموعات OIDC (تكامل مرجعي مع Microsoft Entra ID) وتبادل رموز OAuth 2.0 (RFC 8693، تم التحقق منه على Keycloak 26.2+ و Casdoor v4.32+؛ Microsoft Entra ID OBO في مرحلة تجريبية (Beta)).
- **مصدر كامل وصور خاصة متعددة المعماريات** — كود مصدر قابل للبناء للشركات، صور GHCR خاصة `linux/amd64` + `linux/arm64` مع SBOMs و `SHA256SUMS`، وقوالب Docker Compose.
- **تواصل مباشر مع مشرفي المشروع** — مساعدة تقنية في عمليات النشر المؤسسية (توفر معقول، بدون اتفاقية مستوى خدمة؛ شروط منفصلة لـ OEM، أو المدمج/SaaS، أو التطوير المخصص).

[استكشف واشترِ الوصول المبكر →](https://www.mcphub.app/pricing) · [خارطة طريق الشركات →](https://www.mcphub.app/roadmap) · [برنامج شريك التصميم →](https://www.mcphub.app/pricing/apply) · [إعلان الإطلاق →](https://github.com/samanhappy/mcphub/discussions/1829)

## 👥 المساهمة

المساهمات مرحب بها! راجع [مجتمع Discord](https://discord.gg/2BJehJZVH5) للنقاشات والدعم.

### إضافة خادم إلى Market

لإدراج خادم MCP، افتح طلب سحب يضيف ملفًا واحدًا فقط باسم `servers/<server-id>.json`. استعن [بالإعدادات الحالية](servers/) ووضّح متطلبات التثبيت وطريقة المصادقة وأي تكاليف محتملة. قبل الإرسال، شغّل `node scripts/validate-servers.js` من المجلد الجذر للمستودع. لا تُضمّن ملف `servers.json` المُنشأ تلقائيًا في طلب السحب.

## ❤️ راعٍ

[![Sponsor samanhappy](https://img.shields.io/badge/Sponsor-samanhappy-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/samanhappy)

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/samanhappy)

يمكن للمستخدمين الصينيين أيضاً الدعم عبر WeChat Pay — راجع [中文版](README.zh.md).

### راعٍ للبنية التحتية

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

## الشكر

- [AtomGit](https://atomgit.com/samanhappy/mcphub): يستضيف MCPHub في الصين، مما يجعل المشروع أسهل وصولاً للمستخدمين في البر الرئيسي للصين.

## 🌟 تاريخ النجوم

[![Star History Chart](https://star-history.dera.page/svg?repos=samanhappy/mcphub&type=Date)](https://star-history.dera.page/#samanhappy/mcphub&Date)

## 📄 الرخصة

مرخّص تحت [رخصة Apache 2.0](LICENSE).
