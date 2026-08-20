# RADIK AI BOT — готовый пакет

## Что изменено
- Сигналы по всем OTC-парам с выплатой 92% (не только EUR/USD)
- Если Gemini недоступен — локальный теханализ
- После сигнала сразу таймер 2 мин + цена входа + live-цена
- В конце анимация WIN / LOSE

## Быстрый запуск бота (Python)

```bash
cd artifacts/radik-bot/python-bot
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env
# Впиши в .env:
# POCKET_SSID=42["auth",{...}]
# POCKET_DEMO=true
# API_PORT=8765
# GEMINI_API_KEY=...   (опционально)
python bot.py
```

API: http://0.0.0.0:8765
- GET /health
- GET /pairs
- GET /signal
- GET /price/<pair>
- POST /signal/result

## Фронтенд (Preview)

```bash
cd artifacts/radik-bot
pnpm install   # или npm install
pnpm dev
```

В dev фронт ходит на `/api/bot/...` — нужен прокси на Python-бот
(на Render/Railway пропиши rewrite или запускай оба сервиса).

## Бесплатный хостинг (вместо Replit)

### 1) Render.com (рекомендуется)
1. Зарегистрируйся на https://render.com
2. New → Web Service → Upload this ZIP / connect GitHub
3. Runtime: Python
4. Build: `pip install -r artifacts/radik-bot/python-bot/requirements.txt`
5. Start: `cd artifacts/radik-bot/python-bot && python bot.py`
6. Env vars: POCKET_SSID, POCKET_DEMO, GEMINI_API_KEY (optional)
7. Free tier «sleeps» после простоя — первый запрос может ждать 30–60 сек

### 2) Railway.app
https://railway.app — New Project → Deploy from ZIP/GitHub
Start command same as above. Есть бесплатные кредиты.

### 3) Fly.io
https://fly.io — `fly launch` из папки python-bot

### Фронт отдельно (Vercel / Netlify) — только UI
Собери статику:
```bash
cd artifacts/radik-bot && pnpm install && pnpm build
```
Залей `dist/` на Vercel. В настройках укажи API URL бота.

## Важно
- SSID нельзя светить публично
- Бот не открывает сделки сам — только сигнал + отслеживание
- Для Preview достаточно Python API + фронт локально или на двух free-сервисах
