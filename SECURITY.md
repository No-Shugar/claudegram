# Security

claudegram is a **remote control for your PC**: whatever you can make Claude Code do in a terminal, you can make it do from Telegram. Read this before installing.

## Threat model

| Who / what | What they could do | What stands in the way |
|---|---|---|
| Anyone who controls **your Telegram account** | Everything you can: run tasks, approve commands, edit files on your PC | Telegram's own login. **Turn on Telegram's cloud password (two-step verification)** and review active sessions regularly. |
| Anyone else writing to the bot | Nothing | The bot answers only `ALLOWED_USER_ID`, only in a private chat; forwarded messages are refused; everything else is dropped silently. |
| Someone with your **bot token** | Read what the bot sends you, send messages as the bot | Keep `.env` private. Revoke the token in @BotFather if it leaks. The token alone cannot make the bot run tasks. |
| Programs on your PC | Talk to the local bridge | The bridge listens on 127.0.0.1 only and needs a per-start secret (`~/.claude/tg-bridge.secret`). Malware already on your PC is out of scope. |
| Text inside your projects (prompt injection) | Make Claude want to do something harmful | Same as in a terminal: dangerous actions still need your approval in Telegram. Keep `PERMISSION_MODE=default` unless you trust the projects. |
| The panel page | Send commands to your bot as you | Host **your own** copy (`panel/`, GitHub Pages of your fork). The bot accepts panel data only from you, parses it strictly and refuses a stale panel. Never set `PANEL_URL` to someone else's page. |

## What leaves your PC

- To **Telegram** (not end-to-end encrypted for bots): your messages, Claude's replies and summaries, approval requests (masked for common secret formats — the masking is best-effort, not a guarantee), the session list and limit numbers inside the panel button.
- To **Anthropic**: what any Claude Code session sends.
- Voice messages are transcribed **locally** (voice sidecar); nothing is sent to a speech API.

Do not use claudegram with code or data you may not send to Telegram. Do not install it on a work machine without your employer's approval.

## Defaults

- `PERMISSION_MODE=default`: Claude asks before edits; you answer in Telegram. `acceptEdits` is an explicit opt-in.
- The bot never logs message text.
- One bot instance at a time (port lock); a crash is reported to you, not swallowed.

## Reporting a vulnerability

Please use GitHub's **private vulnerability reporting** (Security tab → "Report a vulnerability"). Do not open a public issue for security problems.
