# Claude On The Go

Remote Claude Code interface via Telegram and WhatsApp. Send prompts from your phone, get Claude's full-powered responses back — with file access, command execution, and session continuity.

## Architecture

```
Phone (Telegram/WhatsApp)
        │
        ▼
  Messaging API  ◄── Daemon polls for new messages
        │
        ▼
  telegram-daemon.mjs / whatsapp-daemon.mjs
        │
        ▼
  claude -p "<prompt>" --resume <session> --output-format json --dangerously-skip-permissions
        │
        ▼
  Parse JSON response → extract result text
        │
        ▼
  Send back via Messaging API → Phone
```

### Telegram Flow (Recommended)

1. **Polling**: Daemon uses Telegram Bot API `getUpdates` with 30s long polling — efficient, no wasted requests
2. **Auth**: Messages filtered by `TELEGRAM_CHAT_ID` (auto-detected on first message if not set)
3. **Dispatch**: Each message spawned as `bash -c 'claude -p ...'` with `CLAUDECODE` env var removed to avoid nested-session errors
4. **Session**: `--resume <session_id>` maintains conversation context across messages; `/new` resets
5. **Response**: Output parsed from JSON (`result` field), chunked at 4000 chars (Telegram limit: 4096) at paragraph/line/space boundaries with `[1/N]` prefixes
6. **Queue**: While Claude is processing, new messages are queued with a "Queued" indicator sent back

### WhatsApp Flow (Twilio)

Same architecture but uses Twilio REST API with 3s interval polling. Subject to Twilio sandbox daily message limits (50/day on free tier).

## Files

| File | Description |
|------|-------------|
| `telegram-daemon.mjs` | Telegram bot daemon (recommended) — zero dependencies |
| `whatsapp-daemon.mjs` | WhatsApp daemon via Twilio — zero dependencies |
| `whatsapp-notify.mjs` | WhatsApp hook for Claude Code notifications & two-way approvals |
| `.env` | Credentials (git-ignored) |
| `.remote` | Presence file — enables WhatsApp two-way approval mode |
| `.gitignore` | Ignores `.env`, `.remote`, `daemon.log` |

## Setup

### Telegram (Free, No Limits)

1. Message [@BotFather](https://t.me/BotFather) on Telegram → `/newbot`
2. Copy the bot token
3. Add to `.env`:
   ```
   TELEGRAM_BOT_TOKEN=<your-bot-token>
   TELEGRAM_CHAT_ID=<your-chat-id>   # optional, auto-detected on first message
   ```
4. Start: `node telegram-daemon.mjs`

### WhatsApp (Twilio)

1. Create a [Twilio](https://www.twilio.com) account
2. Set up WhatsApp sandbox
3. Add to `.env`:
   ```
   TWILIO_ACCOUNT_SID=<sid>
   TWILIO_AUTH_TOKEN=<token>
   TWILIO_WHATSAPP_FROM=whatsapp:+14155238886
   WHATSAPP_TO=whatsapp:+<your-number>
   ```
4. Start: `node whatsapp-daemon.mjs`

## Commands

| Command | Action |
|---------|--------|
| `/new` | Start a fresh conversation (clear session) |
| `/status` | Show uptime, session ID, CWD, message count |
| `/cd <path>` | Change Claude's working directory |
| `/resume <id>` | Resume a specific Claude session |
| `/stop` | Gracefully shut down the daemon |
| `/help` | List available commands |

Any other message is sent directly to Claude as a prompt.

## Running

```bash
# Foreground
node telegram-daemon.mjs

# Background with log
nohup node telegram-daemon.mjs > daemon.log 2>&1 &

# Stop: Ctrl+C, kill, or send /stop via Telegram
```

## Key Design Decisions

- **Zero dependencies**: Pure Node.js — `node:https`, `node:fs`, `node:child_process` only
- **Full tool access**: `--dangerously-skip-permissions` gives Claude unrestricted file/command access
- **Session continuity**: `--resume` maintains context across messages; `/new` resets
- **One-at-a-time**: Messages queue while Claude processes to avoid race conditions
- **Windows compatible**: Uses `bash -c` for spawning to handle env var isolation on Windows
- **Startup conflict recovery**: Calls `deleteWebhook` on startup to clear orphan long-poll connections
