# Продакшен на VPS (netcup VPS 1000 ARM, Ubuntu 24.04)

Те же образы, что на Railway: all-in-one backend (Postgres + сервисы + парсеры) и Keycloak (H2), перед ними Caddy с HTTPS.
Фронтенды собираются `deploy/build-frontends.sh` (на машине с доступом к репозиториям и SSH-ключом) и лежат в `/srv/makon/www/{admin,app,cabinet,site}`.

1. Первый вход по SSH-ключу как root: `bash setup-server.sh deploy` (firewall 22/80/443, fail2ban, swap 4 ГБ, Docker, вход только по ключу).
2. Как `deploy`: клон в `/opt/makon/makon-backend`, `cd deploy && cp .env.example .env && chmod 600 .env`, перенести переменные Railway.
3. DNS: A-записи `api`, `auth` (позже `admin`, `app`) на IP сервера, Cloudflare proxy, SSL Full (strict).
4. Данные с Railway: `/data/secrets.env` и `/data/uploads` → `/srv/makon/data/`; `pg_dumpall` → `bash restore-dump.sh dump.sql`;
   хранилище Keycloak `/opt/keycloak/data/h2` → `/srv/makon/keycloak/`.
5. `docker compose up -d --build`, проверка `https://$API_DOMAIN/health`.
6. Переключение: вебхук бота (MINI_APP_URL/TELEGRAM_WEBHOOK_URL), `VITE_API_URL`/`VITE_KEYCLOAK_URL` на Vercel.
6a. Фронтенды: `bash deploy/build-frontends.sh` (или `... admin app`); в `.env` — `ADMIN_REDIRECT_URIS` (адреса админки для Keycloak, применяются при каждом старте) и `CABINET_URL`.
7. Бэкап: cron `0 22 * * * /opt/makon/makon-backend/deploy/backup.sh` (03:00 Ташкент), restic в Cloudflare R2 при `RESTIC_*` в `.env`.

## Git и CI/CD (git.kalito.uz)

Код живёт в Forgejo `git.kalito.uz/kalito/*` (`docker compose --profile git up -d forgejo`), GitHub — зеркало.
Раннер Actions на этом же сервере: `RUNNER_VERSION=… bash setup-runner.sh` (метка `vps`, по одной задаче).

- `makon-backend`: `.forgejo/workflows/deploy.yml` — тесты API, затем `deploy/ci-deploy.sh`: `main` → прод
  (`/opt/makon/makon-backend`, перед деплоем бэкап), `dev` → тестовая копия (`/opt/makon/dev/makon-backend`,
  `compose.dev.yaml`, данные `/srv/makon-dev`, без коллектора и парсеров, старый тестовый бот).
- Фронтенды: файлы из `deploy/forgejo-workflows/` кладутся в `.forgejo/workflows/deploy.yml` своих репозиториев;
  `deploy/ci-frontend.sh` собирает в контейнере node и кладёт в `/srv/makon/www` (main) или `/srv/makon/www-dev` (dev).
- Тестовые адреса: dev.kalito.uz (мини-апп), dev-admin, dev-cabinet, dev-api. Keycloak общий (те же сотрудники):
  добавьте `https://dev-admin.kalito.uz/*` в `ADMIN_REDIRECT_URIS`.
- Тестовая база из дампа прода: `DEV=1 bash restore-dump.sh dump.sql.gz` (в `/srv/makon-dev/data` сначала secrets.env).
