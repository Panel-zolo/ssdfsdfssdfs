# CryptoPay: backend на SQLite + Telegram Mini App + EXE-админка

## Что нужно
- Хостинг с **Node.js 22.5+** и HTTPS (Render, Railway, VPS, Timeweb Cloud и т.п.). В Node 22.5+ встроен `node:sqlite` — отдельно ставить базу не нужно.
- Токен вашего бота из **@BotFather** (кнопка API Token) — переменная `BOT_TOKEN`.
- Придуманный пароль для EXE — переменная `ADMIN_KEY`.

## База данных
Данные хранятся в SQLite-файле `backend/data/cryptopay.sqlite` (создаётся автоматически). Таблицы:
- `users` — Telegram-пользователи и версия их кошелька;
- `balances` — балансы по каждому активу;
- `history` — история операций.

Именно в эту БД EXE пишет начисление через `POST /api/admin/issue`, а Mini App читает баланс через `GET /api/state` (и обновляет раз в ~4 секунды). Поэтому EXE и Mini App **должны смотреть на один и тот же задеплоенный backend**.

## Переменные окружения
| Переменная | Обязательно | Назначение |
|---|---|---|
| `BOT_TOKEN` | да | Токен бота из BotFather. Им сервер проверяет подпись `initData` из Telegram. |
| `ADMIN_KEY` | да | Ключ для EXE-админки. Придумайте длинный пароль и укажите его в EXE. |
| `ADMIN_IDS` | нет | Ваш Telegram ID (через запятую), чтобы встроенная админка в Mini App тоже могла выдавать средства. |
| `PORT` | нет | Порт сервера. На хостингах обычно задаётся автоматически. |
| `DB_FILE` | нет | Путь к SQLite-файлу. По умолчанию `backend/data/cryptopay.sqlite`. |
| `PUBLIC_DIR` | нет | Папка, откуда отдавать `index.html`. По умолчанию сервер сам находит `index.html` в корне проекта. |

## Деплой
1. Загрузите проект на хостинг так, чтобы рядом лежали `index.html` и папка `backend/`.
   - Start Command: `node backend/server.js`
   - Health Check URL: `/health` (должно вернуться `"ok":true` и `"db":"sqlite"`).
2. Задайте переменные `BOT_TOKEN`, `ADMIN_KEY` (и при желании `ADMIN_IDS`).
3. В **@BotFather** откройте `/newapp` → выберите бота → укажите URL `https://ваш-домен/`.
   Сервер сам отдаёт `index.html` и API по тому же адресу.

Если фронтенд остаётся на статическом хостинге (Netlify/Vercel), а backend — на другом домене, укажите адрес API в ссылке Mini App:
`https://ваш-сайт.netlify.app/?api=https://ваш-backend-домен`
(либо впишите адрес в `CONFIG.apiBase` в `index.html`). Без этого Mini App не сможет получать баланс из БД.

## EXE-админка
Файл: `crypto-wallet-admin/dist/CryptoPayAdmin.exe` (копия на рабочем столе — `CryptoPay Admin.exe`).

1. Запустите EXE.
2. **Адрес сервера (API):** `https://ваш-backend-домен` — обязательно публичный HTTPS-адрес задеплоенного backend. Адрес `http://127.0.0.1:8797` подходит только для локального теста и не достучится до Telegram.
3. **Ключ администратора:** тот же `ADMIN_KEY`, что на сервере. Нажмите «Проверить» — должно появиться «Сервер доступен · Telegram-авторизация и ADMIN_KEY настроены».
4. **Получатель в Telegram:** числовой Telegram ID (виден в профиле Mini App после открытия приложения в Telegram) или `@username` (если пользователь уже хотя бы раз открыл Mini App).
5. Выберите актив, введите сумму и нажмите **«Выдать в Telegram»**.
6. Запись уйдёт в SQLite-БД на сервере. В Telegram Mini App баланс обновится автоматически в течение ~4 секунд на открытом экране или сразу при возврате в приложение. Если не пришло — проверьте, что Mini App открыт с того же backend-домена (или с `?api=`).

## Проверка API вручную (PowerShell)
```powershell
Invoke-RestMethod -Uri "https://ваш-домен/health"

$body = @{ recipient = "123456789"; asset = "RUB"; amount = 25000 } | ConvertTo-Json
Invoke-RestMethod -Uri "https://ваш-домен/api/admin/issue" -Method Post `
  -Headers @{ "X-Admin-Key" = "ВАШ_ADMIN_KEY" } `
  -ContentType "application/json" -Body $body
```

## Безопасность и ограничения
- Это демо-прототип: балансы виртуальные, реальные платежи и блокчейн не подключены.
- Сервер проверяет подпись Telegram `initData` по `BOT_TOKEN`; операции сохранения состояния из Mini App принимаются от пользователя и подходят только для витрины/демо. Для реальных денег нужна полноценная серверная валидация каждой операции и защищённое хранение.
- `BOT_TOKEN` и `ADMIN_KEY` держите только в переменных окружения хостинга; не публикуйте их в HTML.
