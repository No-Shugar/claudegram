# claudegram

**Claude Code in your pocket.** Leave your PC, keep working: talk to your Claude Code sessions from Telegram — text, voice or photos — approve commands, start new sessions, and see your usage limit.

[Русская версия](README.ru.md) · [Security](SECURITY.md) · MIT

> ⚠️ This is a remote control for your PC. Read [SECURITY.md](SECURITY.md) first and turn on Telegram's cloud password.

## What it does

- **Chat with a session** — `/sessions`, tap a session (or type its number), then just write (or send a voice message / photo). Replies come back to Telegram. `/use` returns to the menu.
- **Same session as in the terminal** — requests from Telegram land in the real session history: back at the PC, `/resume` shows everything.
- **Terminal sessions too** — via Claude Code hooks: approval prompts of an open terminal come to Telegram, your answer goes back; a window opened with `cg` gets your messages at once (live, both ways); other windows get them queued until their turn ends.
- **Approvals** — 🔐 "Can I run `npm test`?" → answer in plain words ("yes", "no, run lint first").
- **Commands** — `/panel` `/sessions` `/use` `/status` `/stop` `/stopall` `/limit` `/later` `/new` `/model` `/help`.
- **Panel** — a Telegram Mini App with your sessions, the limit as bars and a task box.
- **`/later`** — "after the limit resets, continue where we stopped".
- **Your setup applies** — sessions run through the Claude Agent SDK with your Claude Code settings, CLAUDE.md, hooks and model choice. The bot is just a connector.

## How it works

```
Telegram ⇄ daemon (Node, long polling) ─┬─ bot sessions: Claude Agent SDK (saved like terminal sessions)
                                        ├─ terminal sessions: hooks → local bridge (127.0.0.1, secret)
                                        └─ voice: local faster-whisper sidecar (optional)
```

## Requirements

- Windows 10/11 (autostart and scripts are Windows-specific)
- Node.js 24+
- Claude Code installed and logged in with your subscription (`ANTHROPIC_API_KEY` must **not** be set — the bot refuses to start, so it never bills the API by surprise)
- A Telegram bot from [@BotFather](https://t.me/BotFather) and your user id from [@userinfobot](https://t.me/userinfobot)
- Optional, for voice: Python 3.11+ (64-bit) and an NVIDIA GPU

## Install

```powershell
git clone https://github.com/<you>/claudegram
cd claudegram
npm ci
npm run build
copy .env.example .env   # fill in TELEGRAM_BOT_TOKEN and ALLOWED_USER_ID
npm start                # first run in the foreground; send /help to your bot
```

**Terminal hooks** (approvals and messages for open terminal windows):

```powershell
node scripts/install-hook.mjs          # shows what would change in ~/.claude/settings.json
node scripts/install-hook.mjs --yes    # backs the file up, then writes
node scripts/install-hook.mjs --remove --yes   # undo
```

**Live terminal windows — `cg`** (recommended): open Claude Code with `cg` instead of `claude`. What you write to that session in Telegram appears in the window at once, Claude answers there, and the answer comes back to Telegram — no queue, no `/resume` when you are back. It uses Claude Code [channels](https://code.claude.com/docs/en/channels) (research preview): Claude Code asks once per start to confirm the development channel.

```powershell
node scripts/install-cg.mjs          # shows where cg.cmd would go
node scripts/install-cg.mjs --yes    # writes it (default: %USERPROFILE%\.local\bin)
cg                                   # pick a recent session of any folder (number), Enter = new one here
cg new                               # new session here
cg --resume / cg -c / ...            # any claude arguments work
```
Windows opened with plain `claude` still work through the hooks: messages wait until the window's current step ends.

**Autostart** (hidden, restarts after crashes):

```powershell
powershell -File scripts\install-task.ps1        # shows what would be registered
powershell -File scripts\install-task.ps1 -Yes
powershell -File scripts\install-task.ps1 -Remove -Yes   # undo
node scripts/restart.mjs                         # restart after an update
```

**Voice** (optional):

```powershell
py -3 -m venv voice\.venv
voice\.venv\Scripts\pip install -r voice\requirements.txt
```
The autostart script starts the voice sidecar when `voice\.venv` exists.

**Panel** (optional): fork this repo, enable **Settings → Pages → Source: GitHub Actions** — the `panel` workflow publishes `panel/`. Then set `PANEL_URL=https://<you>.github.io/<repo>/` in `.env`. Use your own copy only (see SECURITY.md).

**`/limit`** shows your 5-hour and weekly usage from `~/.claude/usage-guard/state.json`. claudegram does **not** write this file: you need your own [status line](https://docs.claude.com/en/docs/claude-code/statusline) script that saves the usage numbers there in this shape: `{ "updated_at": <sec>, "windows": { "five_hour": { "used_percentage": 31, "resets_at": <sec> }, "seven_day": { … } } }`. Without it, `/limit` and the panel say there is no data (`/later` then asks you for a time).

## Configuration

See [.env.example](.env.example). The important one: `PERMISSION_MODE` — `default` (Claude asks before edits, you answer in Telegram) or `acceptEdits`.

Bot sessions run with `TG_BOT_SESSION=1` (the terminal hooks stay silent there) and `ECC_GATEGUARD=off` (turns off the "fact-forcing" gate of the ECC plugin, if you use it: approvals come from Telegram, the gate would only block the first command).

## Development

```powershell
npm run build
npm test
```

Issues and pull requests are welcome. Please don't include real tokens, ids, paths or project names in issues, tests or examples.

## License

[MIT](LICENSE)
