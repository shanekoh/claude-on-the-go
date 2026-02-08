# Claude on the Go

Approve or deny Claude Code tool calls from your phone via WhatsApp.

This is a zero-dependency Node.js hook for [Claude Code](https://docs.anthropic.com/en/docs/claude-code) that sends WhatsApp messages through Twilio whenever Claude wants to run a command, write a file, or edit code — and waits for your reply before proceeding.

## How it works

```
Claude Code wants to run `rm -rf node_modules`
        │
        ▼
  Hook fires (PreToolUse)
        │
        ▼
  Is .remote file present?
   ┌────┴────┐
   No       Yes
   │         │
   ▼         ▼
 Normal    Send WhatsApp message:
 terminal  "Claude wants to use Bash: rm -rf node_modules"
 prompt    "Reply 1 to Allow, 2 to Deny"
              │
              ▼
         Poll Twilio API for your reply
              │
         ┌────┴────┐
         1         2
         │         │
         ▼         ▼
       Allow     Deny
```

1. Claude Code triggers a **PreToolUse** hook before executing `Bash`, `Write`, or `Edit` tools
2. The hook checks if a `.remote` file exists (your toggle for remote mode)
3. If remote mode is on, it sends you a WhatsApp message describing what Claude wants to do
4. You reply **1** (Allow) or **2** (Deny) from your phone
5. The hook returns your decision to Claude Code, which proceeds or stops accordingly
6. If you don't reply within 4.5 minutes, it falls back to the normal terminal prompt

It also supports **one-way notifications** — Claude Code events like "task complete" or "input needed" are forwarded to WhatsApp so you know when to check back.

## Setup

### 1. Twilio WhatsApp Sandbox

1. Create a free [Twilio account](https://www.twilio.com/try-twilio)
2. Go to **Messaging > Try it out > Send a WhatsApp message**
3. Follow the instructions to join the sandbox (send the join code from your phone)
4. Note your **Account SID**, **Auth Token**, and the sandbox phone number

### 2. Install the hook

Copy `whatsapp-notify.mjs` somewhere on your machine (e.g. `~/.claude/hooks/`):

```bash
mkdir -p ~/.claude/hooks
cp whatsapp-notify.mjs ~/.claude/hooks/
```

### 3. Configure credentials

Create a `.env` file next to the script:

```bash
cp .env.example ~/.claude/hooks/.env
```

Edit it with your Twilio credentials and WhatsApp number:

```
TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_AUTH_TOKEN=your_auth_token_here
TWILIO_WHATSAPP_FROM=whatsapp:+14155238886
WHATSAPP_TO=whatsapp:+1234567890
```

### 4. Register the hooks in Claude Code settings

Add the following to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node ~/.claude/hooks/whatsapp-notify.mjs",
            "timeout": 300000
          }
        ]
      }
    ],
    "Notification": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node ~/.claude/hooks/whatsapp-notify.mjs",
            "timeout": 15000
          }
        ]
      }
    ]
  }
}
```

### 5. Enable remote mode

Create the toggle file to activate two-way WhatsApp approval:

```bash
touch ~/.claude/hooks/.remote
```

Delete it to go back to normal terminal prompts:

```bash
rm ~/.claude/hooks/.remote
```

## Usage

With remote mode enabled, you can leave Claude Code running unattended. Every time it needs to execute a tool, you'll get a WhatsApp message like:

> **Claude wants to use Bash**
>
> ```
> npm install express
> ```
>
> Reply **1** to Allow, **2** to Deny

Reply from your phone and Claude continues working.

## Limitations

- Uses the Twilio WhatsApp Sandbox (free tier) — production use requires a Twilio-approved WhatsApp sender
- Polling interval is 3 seconds; there may be a slight delay between your reply and Claude proceeding
- Only `Bash`, `Write`, and `Edit` tools require approval — other tools (Read, Glob, Grep, etc.) are auto-allowed
- The sandbox auto-replies with a default message to your responses — this is cosmetic and doesn't affect functionality
