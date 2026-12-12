# Кабинет риелтора и агентства

Фронтенд — отдельный репозиторий `makon-cabinet` (свой домен). Бэкенд — те же сервисы.

## Вход (accounts, `/v1/auth/web/*`, без токена)
| Способ | Как работает |
|---|---|
| Телефон | `POST start {phone}` → `{login_id, poll_token, match, expires_in, phone, bot_username}`. Бот шлёт 6-значный код, устройство и IP, три кнопки с двузначными числами и «Это не я». Браузер крупно показывает `match`; человек вводит код (`verify`) или нажимает в боте то же число, а браузер ждёт (`poll`). |
| Telegram Login | `POST telegram {code, code_verifier, redirect_uri}` (OIDC + PKCE) или `{id_token, nonce}` — для `id_token` `nonce` обязателен (16–100 символов). Проверка подписи по JWKS Telegram, `iss`, `aud` = id бота, `exp`, `nonce`. |
| Кнопка бота | `POST webapp {init_data}` — подпись initData. |
| Из мини-приложения | `POST /v1/me/web-handoff` (только токен мини-приложения; токен кабинета → 403 `FORBIDDEN`, `details.reason = "web_session"`) → одноразовый код на 2 мин. Мини-приложение открывает `CABINET_URL/#handoff=<код>` (во фрагменте, чтобы код не попадал в логи и Referer) → `POST handoff {code}`. |

### Сверка чисел (number matching)
Защита от фишинга «нажмите "Это я"»: подтверждает вход только нажатие числа, которое показано в браузере.
Бот передаёт в accounts `POST /internal/v1/web-login/decide {login_id, telegram_id, decision: "approve", number}` или `{decision: "deny"}`
(callback_data кнопок: `wl:<login_id>:<число>` и `wl:<login_id>:n`). Неверное число сразу отклоняет попытку (`result: "mismatch"`),
второй попытки нет: `poll` и `verify` отвечают `LOGIN_DENIED`. Ввод кода работает как раньше (`LOGIN_CODE_INVALID` с `details.attempts_left`).
Одобренная попытка забирается `poll` только до `expires_at`, позже — `LOGIN_EXPIRED`.

### Лимиты
Код живёт 5 мин, 5 попыток ввода. Входов на номер — 5 за 15 мин, на IP — 20 за час (`RATE_LIMITED`, `Retry-After`).
Каждая попытка `start` пишется в `web_login` и считается в лимит по IP — и для незарегистрированного номера
(`LOGIN_PHONE_UNKNOWN`), и для клиента (`REGISTRATION_REQUIRED`), и для заблокированного (`ACCOUNT_BLOCKED`); тексты ошибок разные (решение продукта).

### Сессии
Войти может только активный хозяин или риелтор с подтверждённым в мини-приложении номером.
Сессия: access-токен клиента (15 мин) с `sid` сессии + refresh-токен (хранится хэшем, ротация, 30 дней скользящего окна).
`GET/DELETE /v1/me/sessions`, `POST /v1/me/sessions/revoke-all`, `POST logout`.

- **Отзыв сразу.** Gateway для токена с `sid` спрашивает accounts `GET /internal/v1/web-sessions/:sid → {alive}` и помнит ответ
  `WEB_SESSION_CHECK_CACHE_SECONDS` (15 с, и «жива», и «отозвана»). Отзыв через этот же gateway (`/v1/me/sessions*`) сбрасывает кэш аккаунта сразу.
  Отозванная или истёкшая сессия → `401 SESSION_REVOKED` («Сеанс завершён на другом устройстве»); на публичных маршрутах токен просто игнорируется.
  Токены мини-приложения `sid` не имеют и не проверяются.
- **Повтор refresh-токена.** Хранится и предыдущий хэш (`prev_refresh_hash`, `rotated_at`). Старый токен в течение 60 с после ротации
  (гонка вкладок) → `401 AUTH_INVALID_TOKEN`, сессия жива. Позже → сессия отзывается, `401 SESSION_REVOKED` (`details.reason = "refresh_reuse"`).

## Объявления (listings, `/v1/me/listings*`)
- `GET /v1/me/listings?limit=&cursor=` (или `page=`) — обычная страница: `{items, next_cursor, prev_cursor, offset, limit}`; по умолчанию и максимум 100.
- `GET /v1/me/listings/:id` — своё объявление в любом состоянии, кроме удалённого; иначе 404.
- `hidden_reason` отдаётся для `hidden` (`stale`, `rejected`, причина модератора, `scam report`) и `archived` (`rented` — «Сдано», `merged into …`).
- Удалённые (`hidden_reason = 'deleted'`) не входят в списки и статистику (избранное, контакты, графики).

## Предложения на запросы (radar)
`POST /v1/requests/:id/offers {listing_id | listing_ids[], message?}` принимает только свои объявления (listings проверяет автора) — иначе `403 FORBIDDEN`,
`details.reason = "not_own_listing"`. За раз до 5 квартир (`listing_ids`): каждая становится отдельным предложением (как подборка Kalito),
уже предложенные этим отправителем пропускаются (`skipped`), если все уже предложены — `409`. Квота на день должна покрыть всю пачку,
иначе `429 OFFER_QUOTA_EXCEEDED` с `details.left`. Клиенту уходит один пост в Telegram в формате подборки Kalito (фото, карточка или список),
с пометкой «Риелтор»/«Хозяин» и кнопкой «Предложения». Ответ: `{id, ids, count, skipped, from_kind}`.
Своё объявление может нести точку на карте: `lat`, `lng` (оба или ни одного, в пределах Ташкента), карточка тогда отдаёт `geo.exact = true`. В `GET /v1/me/sent-offers` контакт клиента (`telegram`, `phone`, `name`) есть только у предложений
со статусом `open`; контакты берутся одним запросом `POST /internal/v1/accounts/lookup` (поле `contact_phone`).

## Агентства (accounts, `/v1/me/agency*`)
Риелтор создаёт агентство, приглашает агентов по номеру (только риелторы), агент принимает в кабинете.
Не больше `AGENCY_INVITES_PER_DAY` приглашений на агентство за 24 ч (отозванные тоже считаются) → `429 RATE_LIMITED`,
`details = {reason: "agency_invites", limit}`. Сообщения бота о приглашении и принятии — на языке получателя
(шаблоны `agencyInvite`, `agencyJoined` в `telegram-bot/src/messages.ts`, `POST /internal/v1/broadcast {template, params, lang, button: "cabinet", url}`).
Ссылка кнопки принимается, только если её origin совпадает с `CABINET_URL`.
Руководитель видит объявления и статистику команды (`/v1/agency/listings`, `/v1/agency/stats` в listings).

## Переменные
| Переменная | Где | Зачем |
|---|---|---|
| `CABINET_URL` | accounts, бот, gateway (CORS) | адрес кабинета; по умолчанию `https://makon-cabinet.vercel.app` |
| `TELEGRAM_LOGIN_CLIENT_ID`, `TELEGRAM_LOGIN_CLIENT_SECRET` | accounts | Telegram Login из @BotFather → Login Widget; без них кнопка скрыта |
| `TELEGRAM_LOGIN_AUDIENCE` | accounts | `aud` в id_token, по умолчанию id бота из токена |
| `WEB_ACCESS_TTL_SECONDS`, `WEB_SESSION_DAYS` | accounts | 900 и 30 |
| `WEB_CODE_PEPPER` | accounts | ключ HMAC для кодов входа; без него выводится из `INTERNAL_TOKEN` (HMAC с фиксированной меткой) |
| `WEB_LOGIN_PER_IP_PER_HOUR`, `WEB_LOGIN_PER_ACCOUNT_PER_15M` | accounts | лимиты `start`: 20 и 5 |
| `AGENCY_INVITES_PER_DAY` | accounts | приглашений на агентство за 24 ч, 20 |
| `WEB_SESSION_CHECK_CACHE_SECONDS` | gateway | сколько помнить ответ «сессия жива/отозвана», 15 (0 — спрашивать всегда) |

## Проверка
`npm test` (юнит) и `npm run e2e` против локального стека (accounts с `TELEGRAM_DEV_LOGIN=on` и без токена бота — код приходит в ответе как `dev_code`).
e2e ходит через gateway с `TRUST_PROXY_HOPS=1` и своим `X-Forwarded-For` на каждый прогон (лимит по IP), бот-кнопки имитирует
вызовом `/internal/v1/web-login/decide` на accounts, а часть предусловий ставит прямо в Postgres (`E2E_PGHOST`, `E2E_PGPORT`, `E2E_PGUSER`; по умолчанию `/tmp`, 5433, `postgres`).
