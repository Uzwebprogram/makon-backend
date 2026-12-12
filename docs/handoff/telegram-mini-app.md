# Подключение Telegram-бота и mini-app

Без токена всё работает локально: бот пишет сообщения в лог, mini-app открывается в браузере через dev-вход. Для настоящего Telegram нужны шаги ниже.

## 1. Бот в BotFather

1. `/newbot` → имя и username (оканчивается на `bot`). Сохраните токен.
2. `/setdomain` не нужен; mini-app подключается кнопкой меню, которую сервис telegram-bot ставит сам.
3. По желанию `/newapp` → короткое имя mini-app, чтобы работали ссылки вида `https://t.me/<bot>/<app>?startapp=listing_123`.
4. `/setdescription`, `/setuserpic` по вкусу.

## 2. Публичный HTTPS

Telegram открывает mini-app и шлёт webhook только по HTTPS.

- mini-app: статическая сборка репозитория `makon-mini-app` на домене, например `https://app.example.uz`.
- API: gateway, например `https://api.example.uz`. Его же адрес получает webhook: `https://api.example.uz/v1/telegram/webhook`.
- Для проверки на своём компьютере подойдёт туннель (Cloudflare Tunnel, ngrok) к портам 5174 и 8000.

## 3. Переменные окружения

| Переменная | Где | Значение |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | accounts, telegram-bot | токен из BotFather |
| `TELEGRAM_BOT_USERNAME` | .env, telegram-bot | username бота без @ (для ссылок в текстах и подписи под постами; по умолчанию берётся из `TELEGRAM_APP_LINK`) |
| `TELEGRAM_CHANNEL` | telegram-bot | необязательно: публичный канал Kalito (`@имя`) для подписи под постами |
| `TELEGRAM_WEBHOOK_URL` | telegram-bot | `https://<api>/v1/telegram/webhook` |
| `TELEGRAM_WEBHOOK_SECRET` | telegram-bot | случайная строка (создаёт gen-env.sh) |
| `MINI_APP_URL` | telegram-bot | `https://<домен mini-app>` |
| `TELEGRAM_DEV_LOGIN` | accounts | `off` |
| `VITE_API_URL` | сборка mini-app | `https://<api>` |
| `VITE_DEV_LOGIN` | сборка mini-app | `off` |
| `CORS_ORIGINS` | gateway | адреса mini-app и админ-панели через запятую |

После перезапуска telegram-bot сам вызывает `setWebhook` (с секретом) и `setChatMenuButton` с кнопкой «Kalito».

## 4. Проверка

1. Напишите боту `/start`: должно прийти приветствие с кнопкой.
2. Откройте mini-app: вход происходит автоматически, без формы.
3. Создайте заявку в «Радаре» и добавьте подходящее объявление через конвейер: в Telegram придёт уведомление.

## Безопасность

- Токен бота храните только в секретах окружения.
- `TELEGRAM_DEV_LOGIN` в production игнорируется, но держите его `off`.
- accounts отклоняет `initData` старше 24 часов и с неверной подписью.
