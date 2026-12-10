# Кабинет риелтора и агентства

Фронтенд — отдельный репозиторий `makon-cabinet` (свой домен). Бэкенд — те же сервисы.

## Вход (accounts, `/v1/auth/web/*`, без токена)
| Способ | Как работает |
|---|---|
| Телефон | `POST start {phone}` → бот шлёт код и кнопки «Это я» / «Это не я». Браузер вводит код (`verify`) или ждёт кнопку (`poll`). Код живёт 5 мин, 5 попыток; 5 входов на номер за 15 мин, 20 на IP за час. |
| Telegram Login | `POST telegram {code, code_verifier, redirect_uri}` (OIDC + PKCE) или `{id_token}`. Проверка подписи по JWKS Telegram, `iss`, `aud` = id бота, `exp`. |
| Кнопка бота | `POST webapp {init_data}` — подпись initData. |
| Из мини-приложения | `POST /v1/me/web-handoff` (токен клиента) → одноразовый код на 2 мин → `POST handoff {code}`. |

Войти может только активный хозяин или риелтор с подтверждённым в мини-приложении номером.
Сессия: access-токен клиента (15 мин) + refresh-токен (хранится хэшем, ротация, 30 дней скользящего окна).
`GET/DELETE /v1/me/sessions`, `POST /v1/me/sessions/revoke-all`, `POST logout`.

## Агентства (accounts, `/v1/me/agency*`)
Риелтор создаёт агентство, приглашает агентов по номеру (только риелторы), агент принимает в кабинете.
Руководитель видит объявления и статистику команды (`/v1/agency/listings`, `/v1/agency/stats` в listings).

## Переменные
| Переменная | Где | Зачем |
|---|---|---|
| `CABINET_URL` | accounts, бот, gateway (CORS) | адрес кабинета; по умолчанию `https://makon-cabinet.vercel.app` |
| `TELEGRAM_LOGIN_CLIENT_ID`, `TELEGRAM_LOGIN_CLIENT_SECRET` | accounts | Telegram Login из @BotFather → Login Widget; без них кнопка скрыта |
| `TELEGRAM_LOGIN_AUDIENCE` | accounts | `aud` в id_token, по умолчанию id бота из токена |
| `WEB_ACCESS_TTL_SECONDS`, `WEB_SESSION_DAYS` | accounts | 900 и 30 |

## Проверка
`npm test` (юнит) и `npm run e2e` против локального стека (accounts с `TELEGRAM_DEV_LOGIN=on` и без токена бота — код приходит в ответе как `dev_code`).
