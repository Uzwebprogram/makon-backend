# Архитектура Kalito

## Схема

```
 Telegram-каналы, OLX.uz, joymee.uz ──► pipeline (Python) ──► listings ──outbox──► radar ──outbox──► telegram-bot ──► клиент в Telegram
                         │                    ▲                   │  ▲
                         └──► operations      │                   │  └── accounts (язык, режим уведомлений)
                              (источники,     │                   │
                               запуски)       │                   │
 Mini-app (клиент) ──┐                        │                   │
                     ├──► gateway :8000 ──────┴───────────────────┴──► accounts, operations
 Админ-панель ───────┘      │
                            └── проверка токена: клиент = Ed25519 JWT от accounts,
                                                 сотрудник = Keycloak RS256 (realm makon-staff)
```

## Сервисы и данные

| Сервис | Владеет данными | Главное |
|---|---|---|
| gateway | нет | маршрутизация, проверка токенов, Redis rate limit, CORS, `X-Request-Id`; во внутренние сервисы передаёт `X-Internal-Token` и заголовки личности |
| accounts | `account`, `realtor_profile`, аудит | вход по Telegram `initData` (HMAC), выпуск клиентского токена, профиль, заявка риелтора, блокировки, управление сотрудниками через Keycloak Admin API |
| listings | `district`, `listing`, `post`, `duplicate_candidate`, `report`, `favorite`, `contact_reveal`, outbox, аудит | приём разобранных постов, склейка повторных публикаций, кандидаты в повторы, рыночная медиана, лента и фильтры, разбор поискового запроса |
| radar | `request`, `match`, `offer`, inbox, outbox, аудит | заявки клиентов, совпадения новых объявлений, предложения от хозяев и риелторов с дневными квотами, дайджест 09:00 и 19:00 (Ташкент) |
| operations | `source`, `pipeline_run`, `parser`, `parser_run`, `parser_item`, `setting`, `content`, `ticket`, аудит | список каналов, журнал конвейера, настройки, тексты на трёх языках, поддержка |
| telegram-bot | нет | webhook (`/start`, `/help`, кнопка mini-app), отправка уведомлений по шаблонам uz/ru/en |
| pipeline | нет | опрос каналов, извлечение полей (комнаты, площадь, этаж, цена, район, телефон, кто сдаёт), отсев не-аренды |

Каждый сервис ходит в свою базу PostgreSQL под ролью `<svc>_app` (только DML). Миграции выполняет `<svc>_owner`.

## Аутентификация

- **Клиенты**: mini-app отправляет `Telegram.WebApp.initData` в `POST /v1/auth/telegram`. accounts проверяет подпись токеном бота и срок, создаёт или обновляет аккаунт и выдаёт JWT (EdDSA, `iss=makon-accounts`, `aud=makon-client-api`, 1 час по умолчанию, `CLIENT_TOKEN_TTL_SECONDS`). Gateway проверяет его публичным ключом.
- **Сотрудники**: админ-панель входит в Keycloak (Authorization Code + PKCE, клиент `makon-admin`). Gateway проверяет RS256-токен по JWKS realm `makon-staff` и аудиторию `makon-admin-api`. Роли: ADMIN, MODERATOR, ANALYST, MARKETER, SUPPORT, FINANCE. Каждый сервис сам проверяет роль на каждом запросе; меню панели только скрывает недоступное.
- **Внутренние вызовы**: заголовок `X-Internal-Token`; маршруты `/internal/v1/*` наружу не публикуются.

### Защита от парсинга и перебора

- Каталог (`/v1/listings`, `/v1/listings/:id`, `/v1/search`, `/v1/collections`, `/v1/banners`) доступен только с клиентским токеном; без входа открыт лишь справочник районов `/v1/districts`.
- Лимиты в gateway работают и без Redis (счётчики в памяти одного экземпляра): анонимно `RATE_LIMIT_IP_PER_MINUTE` (300) с IP, вход `POST /v1/auth/*` `RATE_LIMIT_AUTH_IP_PER_MINUTE` (120) с IP, чтение каталога `RATE_LIMIT_CATALOGUE_PER_HOUR` (600) на аккаунт, плюс прежний поминутный лимит на аккаунт. Ответ 429 с `Retry-After`.
- Телефоны, @ники и ссылки в тексте объявления (`description`, `original_post`) скрыты, пока клиент не открыл контакт этого объявления (автору видно всё). Новых контактов в сутки на аккаунт: `CONTACT_REVEALS_PER_DAY` (40); повторное открытие не считается.
- Keycloak: при каждом старте `railway-start.sh` включает защиту от перебора паролей в realm `master` (там bootstrap-админ) и `makon-staff`; `KC_HARDEN=off` отключает.

## События

Транзакционный outbox: запись события в той же транзакции, что и изменение, отдельный цикл отправляет её с повторами (exponential backoff, `FOR UPDATE SKIP LOCKED`). Получатель хранит id события в inbox, повтор не обрабатывается дважды.

1. listings: `listing.created` → radar `/internal/v1/events`
2. radar находит подходящие заявки, пишет `match` и `notify.match` в свой outbox
3. отправщик radar учитывает режим уведомлений клиента (сразу, дайджест, выкл.), берёт язык из accounts и вызывает telegram-bot `/internal/v1/send`

## Ключевые правила предметной области

- Рыночная цена: медиана по району и числу комнат за 60 дней (минимум 3 объявления). «Хорошая цена» от −10%, «подозрительно» от −30%. Пороги в настройках.
- Повторы: тот же телефон и те же параметры → это одна карточка, пост добавляется к ней. Те же параметры без телефона → кандидат в повторы на ручную сверку. Телефон в 3+ объявлениях → риелтор.
- Радар: до 3 активных заявок на пользователя; предложений в день на заявку: хозяин 5, риелтор с платным тарифом 10, с бесплатным 5.
- Контакт по предложению открывается только после согласия клиента.

## Ошибки

Единый формат: `{"error": {"code", "message", "details", "request_id", "retryable"}}`, текст на языке из `Accept-Language` (uz, ru, en).
