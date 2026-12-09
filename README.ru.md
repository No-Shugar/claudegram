# claudegram

**Claude Code в кармане.** Ушёл от ПК — продолжаешь работать: общаешься со своими сессиями Claude Code из Telegram текстом, голосом или фото, подтверждаешь команды, запускаешь новые сессии и видишь лимит.

[English](README.md) · [Безопасность](SECURITY.md) · MIT

> ⚠️ Это пульт управления твоим ПК. Сначала прочитай [SECURITY.md](SECURITY.md) и включи облачный пароль Telegram.

## Что умеет

- **Разговор с сессией** — `/sessions`, нажимаешь сессию (или пишешь номер) и просто пишешь (или голосовое / фото). Ответы приходят в Telegram. `/use` — назад в меню.
- **Та же сессия, что в терминале** — запросы из Telegram попадают в настоящую историю сессии: вернулся к ПК, `/resume` — и всё видно.
- **Сессии в терминале тоже** — через хуки Claude Code: запросы разрешений открытого окна приходят в Telegram, ответ уходит обратно; окно, открытое через `cg`, получает твои сообщения сразу (вживую, в обе стороны); остальные — в очередь, до конца шага.
- **Разрешения** — 🔐 «Можно запустить `npm test`?» → отвечаешь словами («да», «нет, сначала lint»).
- **Команды** — `/panel` `/sessions` `/use` `/status` `/stop` `/stopall` `/limit` `/later` `/new` `/model` `/help`.
- **Панель** — мини-приложение Telegram: сессии, лимит полосками, поле задачи.
- **`/later`** — «после сброса лимита доделай то, на чём остановились».
- **Твои настройки работают** — сессии идут через Claude Agent SDK с твоими настройками Claude Code, CLAUDE.md, хуками и выбором модели. Бот — только соединитель.

## Как устроено

```
Telegram ⇄ демон (Node, long polling) ─┬─ сессии бота: Claude Agent SDK (сохраняются как терминальные)
                                       ├─ сессии терминала: хуки → локальный мост (127.0.0.1, секрет)
                                       └─ голос: локальный faster-whisper (по желанию)
```

## Что нужно

- Windows 10/11 (автозапуск и скрипты — под Windows)
- Node.js 24+
- Установленный Claude Code, вход по подписке (`ANTHROPIC_API_KEY` задан быть **не должен** — бот тогда не запустится и не спишет деньги с API)
- Бот от [@BotFather](https://t.me/BotFather) и твой ID от [@userinfobot](https://t.me/userinfobot)
- Для голоса (по желанию): Python 3.11+ (64-бит) и видеокарта NVIDIA

## Установка

```powershell
git clone https://github.com/<ты>/claudegram
cd claudegram
npm ci
npm run build
copy .env.example .env   # заполни TELEGRAM_BOT_TOKEN и ALLOWED_USER_ID
npm start                # первый запуск в окне; напиши боту /help
```

**Хуки терминала** (разрешения и сообщения для открытых окон):

```powershell
node scripts/install-hook.mjs          # покажет, что изменится в ~/.claude/settings.json
node scripts/install-hook.mjs --yes    # сделает резервную копию и запишет
node scripts/install-hook.mjs --remove --yes   # откат
```

**Живые окна терминала — `cg`** (рекомендуется): открывай Claude Code командой `cg` вместо `claude`. Что пишешь этой сессии в Telegram, сразу появляется в окне, Claude отвечает там, ответ приходит в Telegram — без очереди и без `/resume`, когда вернёшься. Работает через [каналы](https://code.claude.com/docs/en/channels) Claude Code (пробная версия): при каждом запуске Claude Code один раз спросит подтверждение канала разработки.

```powershell
node scripts/install-cg.mjs          # покажет, куда положит cg.cmd
node scripts/install-cg.mjs --yes    # запишет (по умолчанию %USERPROFILE%\.local\bin)
cg                                   # выбор недавней сессии из любой папки (номер), Enter — новая здесь
cg new                               # новая сессия здесь
cg --resume / cg -c / ...            # любые аргументы claude
```
Окна, открытые обычным `claude`, работают через хуки: сообщения ждут конца текущего шага в окне.

**Автозапуск** (без окна, перезапуск после сбоев):

```powershell
powershell -File scripts\install-task.ps1        # покажет, что будет зарегистрировано
powershell -File scripts\install-task.ps1 -Yes
powershell -File scripts\install-task.ps1 -Remove -Yes   # откат
node scripts/restart.mjs                         # перезапуск после обновления
```

**Голос** (по желанию):

```powershell
py -3 -m venv voice\.venv
voice\.venv\Scripts\pip install -r voice\requirements.txt
```
Автозапуск поднимает голосовой модуль, если есть `voice\.venv`.

**Панель** (по желанию): сделай форк, включи **Settings → Pages → Source: GitHub Actions** — workflow `panel` опубликует `panel/`. Потом в `.env`: `PANEL_URL=https://<ты>.github.io/<репо>/`. Только своя копия (см. SECURITY.md).

**`/limit`** показывает расход за 5 часов и неделю из `~/.claude/usage-guard/state.json`. claudegram этот файл **не пишет**: нужен свой скрипт [строки состояния](https://docs.claude.com/en/docs/claude-code/statusline), который сохраняет туда цифры расхода в таком виде: `{ "updated_at": <сек>, "windows": { "five_hour": { "used_percentage": 31, "resets_at": <сек> }, "seven_day": { … } } }`. Без него `/limit` и панель скажут, что данных нет (а `/later` спросит время).

## Настройки

См. [.env.example](.env.example). Главная: `PERMISSION_MODE` — `default` (Claude спрашивает перед правками, отвечаешь в Telegram) или `acceptEdits`.

Сессии бота запускаются с `TG_BOT_SESSION=1` (хуки терминала там молчат) и `ECC_GATEGUARD=off` (выключает «fact-forcing» проверку плагина ECC, если он у тебя стоит: разрешения приходят из Telegram, проверка лишь блокировала бы первую команду).

## Разработка

```powershell
npm run build
npm test
```

Issues и pull requests приветствуются. Пожалуйста, без настоящих токенов, ID, путей и названий проектов в issues, тестах и примерах.

## Лицензия

[MIT](LICENSE)
