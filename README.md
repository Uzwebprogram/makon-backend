# Kalito · backend

Агрегатор объявлений об аренде квартир в Ташкенте. Объявления собираются из Telegram-каналов, разбираются в карточки, склеиваются повторы и считается рыночная цена.

Репозитории проекта:

| Репозиторий | Что |
|---|---|
| **makon-backend** (этот) | микросервисы, конвейер разбора, Keycloak, инфраструктура, документация |
| [makon-mini-app](https://github.com/Uzwebprogram/makon-mini-app) | Telegram mini-app для клиентов |
| [makon-arm](https://github.com/Uzwebprogram/makon-arm) | админ-панель (АРМ сотрудников) |

MVP: Ташкент, только квартиры, аренда, языки uz / ru / en, без монетизации.

## Состав

```
api/                    Node.js 22.18+ (TypeScript без сборки), node:http, PostgreSQL
  gateway/              :8000  единственный публичный API: маршруты, проверка токенов, rate limit, CORS
  accounts/             :3100  клиенты (вход через Telegram), риелторы, сотрудники (через Keycloak Admin API)
  listings/             :3200  карточки, посты, районы, рыночная цена, повторы, жалобы, избранное
  radar/                :3300  заявки клиентов, совпадения, предложения хозяев и риелторов, квоты
  operations/           :3400  источники, запуски конвейера, настройки, тексты, обращения в поддержку
  telegram-bot/         :3500  webhook бота, кнопка mini-app, отправка уведомлений
  lib/                  общий код: HTTP, ошибки (uz/ru/en), валидация, миграции, outbox, токены
ai/pipeline/            Python 3.13 :3600  разбор постов в поля (правила, без внешних зависимостей), парсеры OLX.uz и joymee.uz (docs/parsers.md)
infra/                  Keycloak realm, создание БД, генерация .env
docs/                   архитектура, ADR, инструкции
```

Подробнее: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Быстрый старт (Docker)

```bash
./infra/dev/gen-env.sh          # создаёт .env со случайными секретами (в git не попадает)
docker compose up --build
```

Фронтенды в отдельных репозиториях. Если склонировать их рядом (`../makon-arm`, `../makon-mini-app`), их можно поднять вместе с бэкендом: `docker compose --profile frontends up --build`.

| Адрес | Что |
|---|---|
| http://localhost:8000 | API gateway |
| http://localhost:8080 | Keycloak (только для сотрудников) |
| http://localhost:5173 | админ-панель (с `--profile frontends`) |
| http://localhost:5174 | mini-app в браузере, dev-вход без Telegram (с `--profile frontends`) |

Первый администратор: логин и временный пароль печатает `gen-env.sh` (`ADMIN_EMAIL` / `ADMIN_INITIAL_PASSWORD` в `.env`). При первом входе Keycloak попросит сменить пароль и подключить приложение-аутентификатор (TOTP).

`SEED_DEMO=true` заполняет базу демо-объявлениями, источниками и текстами.

## Один сервис (Railway, бесплатный тариф)

`Dockerfile` в корне собирает всё в один контейнер: PostgreSQL, accounts, listings, radar, operations, telegram-bot и gateway. Keycloak туда не входит, поэтому вход в админ-панель работает только в полной схеме.

1. Railway: сервис из этого репозитория, Root Directory пустой (корень), публичный домен на порт `8080`.
2. Volume на `/data`, иначе база и сгенерированные ключи обнуляются при каждом деплое.
3. Переменные:

| Переменная | Значение |
|---|---|
| `PORT` | `8080` |
| `TELEGRAM_BOT_TOKEN` | токен бота |
| `MINI_APP_URL` | адрес mini-app на Vercel, например `https://makon-mini-app.vercel.app` |
| `TELEGRAM_APP_LINK` | ссылка на mini-app в Telegram, например `https://t.me/makon_bot/app`; из неё строятся ссылки с метками (Маркетинг), приглашения друзей и подпись «Открыть в Kalito» под постами бота |
| `TELEGRAM_CHANNEL` | необязательно: публичный канал Kalito (`@имя`), его добавляют в подпись под постами бота рядом с @ботом |
| `CORS_ORIGINS` | адреса mini-app и админки через запятую (по умолчанию `makon-mini-app` и `makon-arm` на vercel.app) |
| `SEED_DEMO` | `false` по умолчанию; `true` только для локальных проб (демо-объявления). Объявления собирает коллектор из каналов раздела «Источники» (публичные страницы t.me/s) |

Webhook бота ставится сам на `https://$RAILWAY_PUBLIC_DOMAIN/v1/telegram/webhook`. Внутренний токен и ключи клиентских токенов генерируются при первом запуске и хранятся в `/data`.

## Разработка без Docker

Нужны Node.js 22.18+ (или 24), Python 3.13, PostgreSQL 16+, Redis.

```bash
cd api && npm install
npm run typecheck && npm test          # tsc + node --test
cd ../ai/pipeline && python3 -m unittest discover -s tests
```

Каждый сервис запускается командой `node <service>/src/server.ts` из `api`, миграции: `node <service>/src/migrate.ts` (под ролью `<service>_owner`). Переменные окружения видны в `compose.yaml`.

## Telegram mini-app

Пока токена бота нет, бот работает в режиме логов, а mini-app открывается в браузере через dev-вход (`TELEGRAM_DEV_LOGIN=on`, только вне production). Как подключить настоящего бота: [docs/handoff/telegram-mini-app.md](docs/handoff/telegram-mini-app.md).

## Правила

- Секреты только в `.env` и секретах окружения, никогда в git.
- У каждого сервиса своя база; чужие таблицы не читаются, только API или события.
- Каждое действие сотрудника пишется в аудит своего сервиса.
- Keycloak только для сотрудников. Клиенты входят через Telegram и получают токен accounts.

## Keycloak на Railway (вход в админ-панель)

Отдельный сервис из этого же репозитория: Root Directory `/infra/keycloak`, переменная
`RAILWAY_DOCKERFILE_PATH=Dockerfile.railway`, volume на `/opt/keycloak/data/h2`, публичный домен на порт 8080.
Обязательные переменные: `KC_BOOTSTRAP_ADMIN_PASSWORD`, `KEYCLOAK_ADMIN_CLIENT_SECRET`, `ADMIN_EMAIL`,
`ADMIN_INITIAL_PASSWORD` (по умолчанию `ADMIN_REDIRECT_URI=https://makon-arm.vercel.app/*`).
Сервису бэкенда добавить `KEYCLOAK_URL` и `KEYCLOAK_ISSUER_BASE` (публичный адрес Keycloak) и тот же `KEYCLOAK_ADMIN_CLIENT_SECRET`.
