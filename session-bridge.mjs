#!/usr/bin/env node
// Session bridge: push session IDs to Telegram, pull them back for CLI.
// Usage:
//   node session-bridge.mjs push <session_id>   — send session to Telegram bot
//   node session-bridge.mjs pull                 — read session from .daemon-session.json

import { readFileSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Load .env ───────────────────────────────────────────
function loadEnv() {
  const envPath = join(__dirname, ".env");
  const env = {};
  try {
    for (const line of readFileSync(envPath, "utf-8").split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const i = t.indexOf("=");
      if (i === -1) continue;
      env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
    }
  } catch {
    console.error("Failed to load .env from", envPath);
    process.exit(1);
  }
  return env;
}

// ─── Telegram API ────────────────────────────────────────
function telegramSend(botToken, chatId, text) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify({ chat_id: chatId, text });
    const req = httpsRequest(
      {
        hostname: "api.telegram.org",
        path: `/bot${botToken}/sendMessage`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(postData),
        },
        timeout: 15000,
      },
      (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => {
          try {
            const json = JSON.parse(d);
            json.ok ? resolve(json.result) : reject(new Error(json.description));
          } catch {
            reject(new Error(d));
          }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("Request timeout")); });
    req.write(postData);
    req.end();
  });
}

// ─── Push: send session ID to Telegram ───────────────────
async function push(sessionId) {
  const env = loadEnv();
  const botToken = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;

  if (!botToken) {
    console.error("Missing TELEGRAM_BOT_TOKEN in .env");
    process.exit(1);
  }
  if (!chatId) {
    console.error("Missing TELEGRAM_CHAT_ID in .env");
    console.error("Add TELEGRAM_CHAT_ID=<your_chat_id> to ~/.claude/hooks/.env");
    console.error("(Send any message to the bot first, then check daemon logs for the auto-detected ID)");
    process.exit(1);
  }

  // Send human-readable notification
  await telegramSend(
    botToken,
    chatId,
    `Session migrated from CLI:\n${sessionId}\n\nContinue chatting here.`
  );

  // Send /resume command so the daemon picks it up automatically
  await telegramSend(botToken, chatId, `/resume ${sessionId}`);

  console.log("Session pushed to Telegram successfully.");
  console.log(`Session ID: ${sessionId}`);
}

// ─── Pull: read session ID from daemon file ──────────────
function pull() {
  const filePath = join(__dirname, ".daemon-session.json");

  if (!existsSync(filePath)) {
    console.error("No session file found (.daemon-session.json)");
    console.error("Use /handoff in the Telegram bot first.");
    process.exit(1);
  }

  try {
    const data = JSON.parse(readFileSync(filePath, "utf-8"));
    const id = data.sessionId;

    if (!id) {
      console.error("Session file exists but contains no session ID.");
      process.exit(1);
    }

    console.log(`Session ID: ${id}`);
    console.log(`Resume with: claude --resume ${id}`);

    // Delete after reading (one-time use)
    unlinkSync(filePath);
  } catch (err) {
    console.error("Failed to read session file:", err.message);
    process.exit(1);
  }
}

// ─── Main ────────────────────────────────────────────────
const [,, command, ...rest] = process.argv;

if (command === "push") {
  const sessionId = rest[0];
  if (!sessionId) {
    console.error("Usage: node session-bridge.mjs push <session_id>");
    process.exit(1);
  }
  push(sessionId).catch((err) => {
    console.error("Push failed:", err.message);
    process.exit(1);
  });
} else if (command === "pull") {
  pull();
} else {
  console.error("Usage:");
  console.error("  node session-bridge.mjs push <session_id>");
  console.error("  node session-bridge.mjs pull");
  process.exit(1);
}
