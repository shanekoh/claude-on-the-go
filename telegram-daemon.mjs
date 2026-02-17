#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

// ─── Load .env ───────────────────────────────────────────
const __dirname = dirname(fileURLToPath(import.meta.url));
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
  console.error("Failed to load .env");
  process.exit(1);
}

const BOT_TOKEN = env.TELEGRAM_BOT_TOKEN;
let CHAT_ID = env.TELEGRAM_CHAT_ID || null;

if (!BOT_TOKEN) {
  console.error("Missing TELEGRAM_BOT_TOKEN in .env");
  console.error("1. Message @BotFather on Telegram → /newbot");
  console.error("2. Add TELEGRAM_BOT_TOKEN=<token> to ~/.claude/hooks/.env");
  process.exit(1);
}

// ─── Persistent state ────────────────────────────────────
const STATE_FILE = join(__dirname, ".daemon-state.json");
const DAEMON_SESSION_FILE = join(__dirname, ".daemon-session.json");

function loadPersistedState() {
  try {
    if (existsSync(STATE_FILE)) {
      return JSON.parse(readFileSync(STATE_FILE, "utf-8"));
    }
  } catch (err) {
    console.error("Failed to load .daemon-state.json:", err.message);
  }
  return {};
}

const persisted = loadPersistedState();

const state = {
  updateOffset: persisted.updateOffset || 0,
  currentSessionId: persisted.currentSessionId || null,
  currentCwd: persisted.currentCwd || process.cwd(),
  isProcessing: false,
  messageQueue: [],
  messageCount: persisted.messageCount || 0,
  startTime: Date.now(),
  shuttingDown: false,
};

function saveState() {
  try {
    writeFileSync(
      STATE_FILE,
      JSON.stringify({
        updateOffset: state.updateOffset,
        currentSessionId: state.currentSessionId,
        currentCwd: state.currentCwd,
        messageCount: state.messageCount,
        savedAt: new Date().toISOString(),
      }) + "\n"
    );
  } catch (err) {
    console.error("Failed to save .daemon-state.json:", err.message);
  }
}

function writeDaemonSession(sessionId) {
  try {
    writeFileSync(
      DAEMON_SESSION_FILE,
      JSON.stringify({ sessionId, timestamp: new Date().toISOString() }) + "\n"
    );
  } catch (err) {
    console.error("Failed to write .daemon-session.json:", err.message);
  }
}

// ─── Telegram API helpers ────────────────────────────────

function telegramApi(method, params = {}) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify(params);
    const req = httpsRequest(
      {
        hostname: "api.telegram.org",
        path: `/bot${BOT_TOKEN}/${method}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(postData),
        },
        timeout: 40000,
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

function sendMessage(chatId, text) {
  return telegramApi("sendMessage", { chat_id: chatId, text });
}

function getUpdates(offset, timeout = 30) {
  return telegramApi("getUpdates", {
    offset,
    timeout,
    allowed_updates: ["message"],
  });
}

// ─── Chunked sending ────────────────────────────────────

function splitText(text, maxLen = 4000) {
  if (text.length <= maxLen) return [text];

  const chunks = [];
  let remaining = text;

  while (remaining.length > maxLen) {
    let splitAt = -1;

    const paraIdx = remaining.lastIndexOf("\n\n", maxLen);
    if (paraIdx > maxLen * 0.3) {
      splitAt = paraIdx + 2;
    } else {
      const lineIdx = remaining.lastIndexOf("\n", maxLen);
      if (lineIdx > maxLen * 0.3) {
        splitAt = lineIdx + 1;
      } else {
        const spaceIdx = remaining.lastIndexOf(" ", maxLen);
        if (spaceIdx > maxLen * 0.3) {
          splitAt = spaceIdx + 1;
        } else {
          splitAt = maxLen;
        }
      }
    }

    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

async function sendChunked(chatId, text) {
  const chunks = splitText(text);
  for (let i = 0; i < chunks.length; i++) {
    const prefix = chunks.length > 1 ? `[${i + 1}/${chunks.length}] ` : "";
    await sendMessage(chatId, prefix + chunks[i]);
  }
}

// ─── Run Claude ──────────────────────────────────────────

function runClaude(prompt, sessionId, cwd) {
  return new Promise((resolve) => {
    // Use stdin pipe (-p -) to pass prompts, avoiding Windows arg mangling
    const args = ["-p", "-", "--output-format", "json"];
    if (sessionId) args.push("--resume", sessionId);
    args.push("--dangerously-skip-permissions");

    const childEnv = { ...process.env };
    delete childEnv.CLAUDECODE;
    delete childEnv.CLAUDE_CODE_SESSION;

    const cmd = ["claude", ...args].join(" ");
    const proc = spawn("bash", ["-c", cmd], {
      cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    // Write prompt to stdin then close it
    proc.stdin.write(prompt);
    proc.stdin.end();

    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => (stdout += d));
    proc.stderr.on("data", (d) => (stderr += d));

    const timer = setTimeout(() => {
      proc.kill();
      resolve({ error: true, text: "Error: Claude timed out (5 min)", sessionId });
    }, 5 * 60 * 1000);

    proc.on("close", (code, signal) => {
      clearTimeout(timer);

      if (code !== 0 && code !== null) {
        resolve({
          error: true,
          text: `Error (exit ${code}): ${stderr.slice(0, 500) || stdout.slice(0, 500) || "unknown error"}`,
          sessionId,
        });
        return;
      }

      if (signal) {
        resolve({ error: true, text: `Error: killed by ${signal}`, sessionId });
        return;
      }

      try {
        const json = JSON.parse(stdout);
        resolve({
          error: false,
          text: json.result || json.text || stdout.slice(0, 3000),
          sessionId: json.session_id || sessionId,
          costUsd: json.cost_usd ?? null,
        });
      } catch {
        resolve({
          error: false,
          text: stdout.slice(0, 3000) || "(empty response)",
          sessionId,
        });
      }
    });
  });
}

// ─── Special commands ────────────────────────────────────

function formatUptime(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${h}h ${m}m ${sec}s`;
}

async function handleCommand(chatId, body) {
  const lower = body.toLowerCase().trim();

  if (lower === "/new") {
    state.currentSessionId = null;
    saveState();
    await sendMessage(chatId, "Session cleared. Next message starts a fresh conversation.");
    return true;
  }

  if (lower === "/status") {
    const uptime = formatUptime(Date.now() - state.startTime);
    const lines = [
      "Daemon Status",
      "",
      `Uptime: ${uptime}`,
      `Session: ${state.currentSessionId ? state.currentSessionId.slice(0, 12) + "..." : "(none)"}`,
      `CWD: ${state.currentCwd}`,
      `Messages processed: ${state.messageCount}`,
      `Queue: ${state.messageQueue.length}`,
      `Processing: ${state.isProcessing ? "yes" : "no"}`,
    ];
    await sendMessage(chatId, lines.join("\n"));
    return true;
  }

  if (lower.startsWith("/cd ")) {
    const newPath = body.slice(4).trim();
    if (!newPath) {
      await sendMessage(chatId, "Usage: /cd <path>");
      return true;
    }
    const resolved = newPath.startsWith("/") || newPath.match(/^[A-Za-z]:/)
      ? newPath
      : join(state.currentCwd, newPath);

    if (existsSync(resolved)) {
      state.currentCwd = resolved;
      saveState();
      await sendMessage(chatId, `CWD changed to: ${resolved}`);
    } else {
      await sendMessage(chatId, `Path not found: ${resolved}`);
    }
    return true;
  }

  if (lower.startsWith("/resume ")) {
    const id = body.slice(8).trim();
    if (!id) {
      await sendMessage(chatId, "Usage: /resume <session-id>");
      return true;
    }
    state.currentSessionId = id;
    saveState();
    await sendMessage(chatId, `Session set to: ${id}`);
    return true;
  }

  if (lower === "/handoff") {
    if (!state.currentSessionId) {
      await sendMessage(chatId, "No active session to hand off.");
      return true;
    }
    const id = state.currentSessionId;
    writeDaemonSession(id);
    await sendMessage(
      chatId,
      [
        `Session ID: ${id}`,
        "",
        "Resume on CLI:",
        `claude --resume ${id}`,
      ].join("\n")
    );
    state.currentSessionId = null;
    saveState();
    return true;
  }

  if (lower === "/stop") {
    await sendMessage(chatId, "Daemon shutting down. Goodbye!");
    shutdown();
    return true;
  }

  if (lower === "/help" || lower === "/start") {
    const lines = [
      "Claude Code Telegram Daemon",
      "",
      "/new - Start fresh conversation",
      "/status - Show daemon status",
      "/cd <path> - Change working directory",
      "/resume <id> - Resume a session",
      "/handoff - Hand session to CLI",
      "/stop - Shut down daemon",
      "/help - Show this help",
      "",
      "Any other message is sent to Claude as a prompt.",
    ];
    await sendMessage(chatId, lines.join("\n"));
    return true;
  }

  return false;
}

// ─── Process message ─────────────────────────────────────

async function processMessage(chatId, body) {
  if (body.startsWith("/")) {
    const handled = await handleCommand(chatId, body);
    if (handled) return;
  }

  state.messageCount++;
  console.log(`[${new Date().toISOString()}] Prompt: ${body.slice(0, 80)}...`);

  const result = await runClaude(body, state.currentSessionId, state.currentCwd);

  if (!result.error && result.sessionId) {
    state.currentSessionId = result.sessionId;
    writeDaemonSession(result.sessionId);
    saveState();
  }

  await sendChunked(chatId, result.text);

  if (result.error) {
    console.error(`[${new Date().toISOString()}] Claude error: ${result.text.slice(0, 200)}`);
  } else {
    console.log(`[${new Date().toISOString()}] Response sent (${result.text.length} chars)`);
  }
}

// ─── Queue processor ─────────────────────────────────────

async function drainQueue() {
  if (state.isProcessing || state.messageQueue.length === 0) return;

  state.isProcessing = true;

  while (state.messageQueue.length > 0) {
    const { chatId, text } = state.messageQueue.shift();
    try {
      await processMessage(chatId, text);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] processMessage error:`, err.message);
      try {
        await sendMessage(chatId, `Error: ${err.message}`);
      } catch {}
    }
  }

  state.isProcessing = false;
}

// ─── Poll loop ───────────────────────────────────────────

async function pollLoop() {
  while (!state.shuttingDown) {
    try {
      const updates = await getUpdates(state.updateOffset, 30);

      for (const update of updates) {
        state.updateOffset = update.update_id + 1;

        const msg = update.message;
        if (!msg || !msg.text) continue;

        const chatId = msg.chat.id;

        // Auth: if CHAT_ID is set, only respond to that chat
        if (CHAT_ID && String(chatId) !== String(CHAT_ID)) {
          console.log(`Ignored message from unauthorized chat ${chatId}`);
          continue;
        }

        // Auto-learn chat ID on first message if not configured
        if (!CHAT_ID) {
          CHAT_ID = String(chatId);
          console.log(`Chat ID auto-set to ${CHAT_ID} — add TELEGRAM_CHAT_ID=${CHAT_ID} to .env to persist`);
        }

        const text = msg.text.trim();
        if (!text) continue;

        console.log(`[${new Date().toISOString()}] New message: ${text.slice(0, 80)}`);

        if (state.isProcessing) {
          state.messageQueue.push({ chatId, text });
          try {
            await sendMessage(chatId, `Queued (${state.messageQueue.length} pending). Processing previous message...`);
          } catch {}
        } else {
          state.messageQueue.push({ chatId, text });
          drainQueue();
        }
      }

      // Persist update offset so restarts don't reprocess old messages
      if (updates.length > 0) saveState();
    } catch (err) {
      if (!state.shuttingDown) {
        console.error(`[${new Date().toISOString()}] Poll error:`, err.message);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }
}

// ─── Initialize ──────────────────────────────────────────

async function initialize() {
  console.log("Telegram Claude Daemon starting...");

  // Verify bot token
  try {
    const me = await telegramApi("getMe");
    console.log(`Bot: @${me.username} (${me.first_name})`);
  } catch (err) {
    console.error("Invalid bot token:", err.message);
    process.exit(1);
  }

  // Force-clear any competing connections (webhooks or orphan long-polls)
  try {
    await telegramApi("deleteWebhook", { drop_pending_updates: false });
    console.log("Cleared webhook/competing connections");
  } catch (err) {
    console.error("deleteWebhook failed:", err.message);
  }

  // Small delay to let Telegram release the old connection
  await new Promise((r) => setTimeout(r, 2000));

  // Flush pending updates (skip if we have a persisted offset)
  if (persisted.updateOffset) {
    console.log(`Restored state: offset=${state.updateOffset}, session=${state.currentSessionId || "(none)"}, cwd=${state.currentCwd}`);
  } else {
    try {
      const pending = await telegramApi("getUpdates", { offset: -1, timeout: 0 });
      if (pending.length > 0) {
        state.updateOffset = pending[pending.length - 1].update_id + 1;
        console.log(`Skipped ${pending.length} old update(s)`);
      }
    } catch (err) {
      console.error("Failed to flush updates:", err.message);
    }
  }

  // Send startup message if we know the chat
  if (CHAT_ID) {
    const startupLines = [
      "Claude Daemon Online",
      "",
      `CWD: ${state.currentCwd}`,
    ];
    if (state.currentSessionId) {
      startupLines.push(`Session: ${state.currentSessionId.slice(0, 12)}... (restored)`);
    }
    startupLines.push("Send any message to chat with Claude.", "Type /help for commands.");
    try {
      await sendMessage(CHAT_ID, startupLines.join("\n"));
      console.log("Startup message sent");
    } catch (err) {
      console.error("Failed to send startup message:", err.message);
    }
  } else {
    console.log("No TELEGRAM_CHAT_ID set — will auto-detect from first message");
  }

  console.log("Polling started (long poll)...");
  pollLoop();
}

// ─── Graceful shutdown ───────────────────────────────────

function shutdown() {
  if (state.shuttingDown) return;
  state.shuttingDown = true;
  console.log("\nShutting down...");
  saveState();

  if (CHAT_ID) {
    sendMessage(CHAT_ID, "Claude Daemon Offline")
      .catch(() => {})
      .finally(() => process.exit(0));
  } else {
    process.exit(0);
  }

  setTimeout(() => process.exit(0), 5000);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
});
process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection:", err);
});

// ─── Start ───────────────────────────────────────────────
initialize();
