# MCPHub

> An open-source, self-hosted MCP gateway and control plane for connecting, controlling, and operating MCP servers.

[![CI](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml/badge.svg)](https://github.com/samanhappy/mcphub/actions/workflows/ci.yml)
[![Версия пакета на npm](https://img.shields.io/npm/v/@samanhappy/mcphub)](https://www.npmjs.com/package/@samanhappy/mcphub)
[![Скачивания образа с Docker Hub](https://img.shields.io/docker/pulls/samanhappy/mcphub)](https://hub.docker.com/r/samanhappy/mcphub)
[![Лицензия](https://img.shields.io/github/license/samanhappy/mcphub)](LICENSE)
[![Discord](https://img.shields.io/badge/discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/2BJehJZVH5)
[![Звёзды на GitHub](https://img.shields.io/github/stars/samanhappy/mcphub?style=social)](https://github.com/samanhappy/mcphub/stargazers)

[English](README.md) | [Français](README.fr.md) | [中文版](README.zh.md) | [日本語](README.ja.md) | Русский | [Tiếng Việt](README.vi.md) | [العربية](README.ar.md) | [한국어](README.ko.md) | [Türkçe](README.tr.md)

MCPHub — единая точка управления между ИИ-клиентами и MCP-серверами. Подключите локальные и удалённые серверы один раз, организуйте их возможности и направляйте к ним запросы через постоянные адреса. Настраивайте доступ с помощью аутентификации, учётных данных с ограниченными правами и видимости для отдельных пользователей. Следите за работой системы с помощью общих журналов, отслеживания активности и мониторинга состояния.

Поддерживаются MCP-клиенты Claude Code, Cursor, Cherry Studio, OpenWebUI и другие приложения, совместимые с MCP.

![Панель управления](assets/dashboard.png)

## 🌐 Сайт, демо и документация

- **Сайт**: [mcphub.app](https://www.mcphub.app/)
- **Документация**: [docs.mcphub.app](https://docs.mcphub.app/)
- **Демоверсия**: [demo.mcphub.app](https://demo.mcphub.app/)
- **Корпоративная версия**: [MCPHub Enterprise](https://www.mcphub.app/pricing)

## 🚀 Возможности

### Подключите один раз — используйте везде

- **Smart Routing** ⭐ — поиск инструментов с помощью ИИ и векторного семантического поиска ([Подробнее](https://docs.mcphub.app/features/smart-routing))
- **Code Mode** — дополнительный режим Smart Routing: модель пишет небольшой фрагмент кода на JavaScript, который ищет и вызывает инструменты в песочнице и возвращает только конечный результат. Это сокращает число запросов и расход токенов ([Подробнее](https://docs.mcphub.app/features/code-mode))
- **Единый MCP-шлюз** — предоставляет доступ ко всем подключённым серверам через постоянные MCP-адреса, в том числе к группам и отдельным серверам
- **Псевдонимы серверов и маршрутизация** — задавайте псевдонимы и направляйте клиентов ко всем серверам, отдельным группам, конкретным серверам или на Smart Routing
- **Поддержка SSE / Streamable HTTP / stdio** — подключайте локальные и удалённые MCP-серверы по поддерживаемым протоколам
- **Передача файлов** — инструменты stdio могут принимать загруженную копию файла клиента или записывать результат в файл, который можно скачать один раз ([Подробнее](docs/features/file-staging.mdx))
- **Skills через MCP** — публикуйте скиллы для агентов на выбранных MCP-адресах или приостанавливайте их публикацию. Для групп можно выбрать, как предоставлять скиллы: через расширение Skills, инструменты MCP или в автоматическом режиме совместимости ([Подробнее](docs/features/skills.mdx))
- **Изменение конфигурации без перезапуска** — добавляйте, удаляйте и обновляйте серверы без остановки работы

### Управление доступом и учётными данными

- **Персональные учётные данные** ⭐ — привязывайте личные ключи к одному общему серверу; данные хранятся в зашифрованном виде, а процессы stdio изолированы друг от друга ([Подробнее](docs/features/per-user-credentials.mdx))
- **Аутентификация и контроль доступа** — управляйте доступом с помощью OAuth 2.0, Bearer-ключей, ключей доступа (passkeys) и настроек видимости серверов и групп
- **Поддержка OAuth 2.0** ⭐ — клиентский и серверный режимы для безопасной аутентификации ([Подробнее](https://docs.mcphub.app/features/oauth))
- **Вход через сторонние сервисы** — интеграция с Better Auth позволяет входить через GitHub и Google (требуется режим базы данных)
- **Управление серверами и группами** — объединяйте серверы в группы, настраивайте видимость и управляйте доступом к инструментам, промптам и ресурсам

### Управление и мониторинг

- **Журналы и отслеживание активности** — просматривайте историю вызовов инструментов, статусы запросов, время их выполнения и журналы серверов
- **Проверка состояния** — следите за состоянием подключений и серверов в одном месте
- **Веб-панель** — настраивайте серверы и управляйте их работой через браузер
- **Прокси для MCP Apps** — прозрачно перенаправляет интерактивные MCP Apps при подключении к отдельному серверу ([Подробнее](https://docs.mcphub.app/features/mcp-apps))
- **Сжатие результатов инструментов** — автоматически уменьшает объём больших текстовых результатов перед отправкой клиенту
- **Режим базы данных** — храните конфигурацию в PostgreSQL для использования в рабочей среде ([Подробнее](https://docs.mcphub.app/configuration/database-configuration))
- **Несколько реплик** — используйте общую конфигурацию в PostgreSQL с явно заданной привязкой сессий к репликам и условиями переподключения ([Руководство по развёртыванию](https://docs.mcphub.app/configuration/replicas))
- **Поддержка Docker** — быстрое развёртывание в контейнере

## 🔧 Быстрый старт

### Требования

- **Docker** (рекомендуется) — самый быстрый способ запустить MCPHub; все команды ниже используют Docker
- **Node.js** `>=22.0.0` и **pnpm** `10.34.9` — нужны только для запуска из исходного кода или локальной разработки (см. [Локальная разработка](#-локальная-разработка))

### Запуск через Docker

```bash
docker run -p 3000:3000 -v ./data:/app/data samanhappy/mcphub
```

Откройте `http://localhost:3000` и войдите под именем `admin`. При первом запуске, если переменная окружения `ADMIN_PASSWORD` не задана, будет сгенерирован случайный пароль и выведен в журнал сервера.

По умолчанию в каталоге `./data` хранятся настройки, учётные записи пользователей и их ключи доступа к серверам.

Чтобы подключить свои серверы, перед первым запуском создайте файл `data/mcp_settings.json` (см. [Настройка](#настройка)). После запуска можно добавлять серверы в панели управления или редактировать существующий файл с последующим перезапуском.

### Настройка

Перед первым запуском создайте файл `data/mcp_settings.json`:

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

📖 Полный список параметров, в том числе настройки OAuth и переменные окружения, приведён в [руководстве по настройке](https://docs.mcphub.app/configuration/mcp-settings).

### Развёртывание в Docker

Готовая команда приведена в разделе [Запуск через Docker](#запуск-через-docker). Сохраняйте подключение каталога `./data`, чтобы настройки, пользователи и привязки учётных данных не потерялись при пересоздании контейнера.

Для `samanhappy/mcphub` доступны два варианта образа:

- **`latest`** — образ по умолчанию. Включает Node.js/pnpm, Python, uv/uvx, Git и инструменты сборки. Подходит для большинства MCP-серверов.
- **`latest-full`** — расширенный образ. Дополнительно включает инструменты Rust (Cargo/rustc), Docker Engine и браузеры Playwright (Chrome и Firefox, только для amd64). Подходит для серверов на Rust и запуска контейнеров внутри контейнера. Имеет больший размер.

Как собрать образ и настроить Docker-in-Docker, читайте в [руководстве по Docker](https://docs.mcphub.app/configuration/docker-setup).

### Развёртывание в один клик

<a href="https://repocloud.io/details/MCPHub/"><img src="https://d16t0pc4846x52.cloudfront.net/deploylobe.svg" alt="Развернуть на RepoCloud" height="42"></a>
<a href="https://railway.com/deploy/mcphub"><img src="https://railway.com/button.svg" alt="Развернуть на Railway" height="42"></a>

### Обновление при использовании персональных учётных данных

В режиме базы данных требуется постоянный ключ `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` или существующий файл ключа: локальный ключ больше не создаётся автоматически. Прежде чем заменять работающий контейнер, создайте резервную копию исходного ключа и сохраните то же значение в секретах развёртывания. Если ключ потерян, одной резервной копии базы данных недостаточно для восстановления зашифрованных учётных данных. Порядок обновления работающей системы и восстановления после неудачного обновления описан в [руководстве по обновлению и восстановлению ключа шифрования](docs/configuration/credential-key-upgrade.mdx).

### Вход в панель управления

Откройте `http://localhost:3000` (данные для входа указаны в разделе [Запуск через Docker](#запуск-через-docker)). Пароль также можно задать заранее:

```bash
# Docker: задайте пароль администратора через переменную окружения
docker run -p 3000:3000 -v ./data:/app/data -e ADMIN_PASSWORD=your-secure-password samanhappy/mcphub
```

> **Совет:** в целях безопасности смените пароль администратора после первого входа.

> **Режим без веб-интерфейса:** задайте `DISABLE_WEB=true`, чтобы отключить встроенную панель управления и запустить только серверную часть, API и MCP-адреса. Это удобно, если вы хотите управлять серверами непосредственно через `mcp_settings.json`.

### Подключение ИИ-клиентов

Подключите ИИ-клиенты (Claude Desktop, Cursor и другие) по одному из адресов:

```
http://localhost:3000/mcp                 # Все доступные серверы
http://localhost:3000/mcp/{group}         # Группа серверов
http://localhost:3000/mcp/{server}        # Отдельный сервер
http://localhost:3000/mcp/$smart          # Умная маршрутизация
http://localhost:3000/mcp/$smart/{group}  # Умная маршрутизация в пределах группы
```

Задайте `SMART_ROUTING_PATH=my_smart`, чтобы использовать `/mcp/my_smart` (и `/mcp/my_smart/{group}`) без символа `$`. Для применения перезапустите MCPHub; адрес `/mcp/$smart` останется доступным. Если задан `BASE_PATH`, добавляйте его перед `/mcp`. Выбранный сегмент пути не должен совпадать с именем существующего сервера, названием группы или её идентификатором.

> **Аутентификация.** По умолчанию MCPHub проверяет учётные данные MCP-клиентов. Чтобы разрешить доступ без проверки, перейдите в раздел **«Ключи»** и отключите параметр **«Включить Bearer-аутентификацию»**. Делайте это только в доверенной среде. Параметр **«Пропустить аутентификацию»** действует только при входе в панель управления.

📖 Подробнее о маршрутах и параметрах запросов — в [справочнике по API](https://docs.mcphub.app/api-reference).

## 📚 Документация

| Тема | Описание |
| ---- | -------- |
| [Быстрый старт](https://docs.mcphub.app/quickstart) | Начало работы за 5 минут |
| [Настройка](https://docs.mcphub.app/configuration/mcp-settings) | Параметры настройки MCP-серверов |
| [Режим базы данных](https://docs.mcphub.app/configuration/database-configuration) | Настройка PostgreSQL для рабочей среды |
| [OAuth](https://docs.mcphub.app/features/oauth) | Настройка клиента и сервера OAuth 2.0 |
| [Smart Routing](https://docs.mcphub.app/features/smart-routing) | Поиск инструментов с помощью ИИ |
| [Code Mode](https://docs.mcphub.app/features/code-mode) | Работа с инструментами в песочнице JavaScript |
| [MCP Apps](https://docs.mcphub.app/features/mcp-apps) | Прозрачное проксирование интерактивных приложений |
| [Руководство по CLI](https://docs.mcphub.app/features/cli) | Управление и вызовы из терминала |
| [Настройка Docker](https://docs.mcphub.app/configuration/docker-setup) | Руководство по развёртыванию в Docker |

## 🧑‍💻 Локальная разработка

```bash
git clone https://github.com/samanhappy/mcphub.git
cd mcphub
pnpm install
pnpm dev
```

В режиме разработки логин — `admin`, пароль — `admin123`. MCPHub сохраняет изменения в отдельном файле `data/mcp_settings.dev.json`, поэтому учётные данные не попадают в `mcp_settings.json` из репозитория.

> В Windows запускайте серверную и клиентскую части отдельно: `pnpm backend:dev`, `pnpm frontend:dev`

📖 Подробнее о настройке окружения — в [руководстве для разработчиков](https://docs.mcphub.app/development).

## 🔍 Стек

- **Бэкенд:** Node.js, Express, TypeScript (ESM).
- **Веб-интерфейс:** React, Vite, Tailwind CSS.
- **Хранение настроек:** по умолчанию файл `mcp_settings.json`; PostgreSQL через TypeORM с расширением pgvector для Smart Routing.
- **Аутентификация:** JWT и bcrypt для локальных учётных записей, Bearer-токены и встроенный сервер OAuth 2.0 (`@node-oauth/oauth2-server`). Дополнительно можно включить вход по ключу доступа (WebAuthn) или через GitHub и Google с помощью Better Auth.
- **Поддержка MCP:** Model Context Protocol SDK.

## 🏢 MCPHub Enterprise

Версию MCPHub с открытым исходным кодом можно свободно развёртывать и использовать. MCPHub Enterprise подходит командам, которым нужны гибкое управление правами администраторов и интеграция с корпоративными системами идентификации.

- **Ролевое управление доступом (RBAC)** — Назначайте права администрирования в соответствии с обязанностями сотрудников.
- **Интеграция с системами идентификации** — Используйте обмен токенами для доступа к подключённым сервисам от имени пользователей.
- **Коммерческая поддержка** — Обратитесь к сопровождающему проекта за технической поддержкой, консультацией по развёртыванию или отдельной оценкой стоимости доработок.

[Подробнее о MCPHub Enterprise →](https://www.mcphub.app/pricing) · [Планы развития продукта →](https://www.mcphub.app/roadmap)

## 👥 Участие в разработке

Мы рады вашему участию! Присоединяйтесь к нашему [сообществу в Discord](https://discord.gg/2BJehJZVH5), чтобы обсудить проект или получить помощь.

### Добавление сервера в Market

Чтобы добавить MCP-сервер в каталог, откройте пул-реквест с одним новым файлом `servers/<server-id>.json`. Возьмите за образец [существующие конфигурации](servers/). Укажите требования к установке, способ аутентификации и возможные расходы. Перед отправкой выполните `node scripts/validate-servers.js` в корне репозитория. Не включайте в пул-реквест автоматически созданный файл `servers.json`.

## ❤️ Поддержать проект

[![Поддержать samanhappy](https://img.shields.io/badge/Sponsor-samanhappy-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/samanhappy)

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/samanhappy)

В Китае также можно поддержать проект через WeChat Pay. Подробности — в [китайской версии README](README.zh.md).

### Спонсоры инфраструктуры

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

## Благодарности

- [AtomGit](https://atomgit.com/samanhappy/mcphub): размещает MCPHub в Китае, упрощая доступ к проекту для пользователей материкового Китая.

## 🌟 Звёзды на GitHub

[![Как менялось число звёзд MCPHub на GitHub](https://star-history.dera.page/svg?repos=samanhappy/mcphub&type=Date)](https://star-history.dera.page/#samanhappy/mcphub&Date)

## 📄 Лицензия

MCPHub распространяется под [лицензией Apache 2.0](LICENSE).
