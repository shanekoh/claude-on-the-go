#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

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

const SID = env.TWILIO_ACCOUNT_SID;
const TOKEN = env.TWILIO_AUTH_TOKEN;
const FROM = env.TWILIO_WHATSAPP_FROM;
const TO = env.WHATSAPP_TO;
if (!SID || !TOKEN || !FROM || !TO) {
  console.error("Missing Twilio credentials in .env");
  process.exit(1);
}

const AUTH = "Basic " + Buffer.from(`${SID}:${TOKEN}`).toString("base64");

// ─── State ───────────────────────────────────────────────
const state = {
  processedSids: new Set(),
  currentSessionId: null,
  currentCwd: process.cwd(),
  isProcessing: false,
  messageQueue: [],
  messageCount: 0,
  startTime: Date.now(),
  pollTimer: null,
  shuttingDown: false,
};

// ─── Twilio helpers ──────────────────────────────────────

function twilioSend(text) {
  return new Promise((resolve, reject) => {
    const postData = new URLSearchParams({
      From: FROM,
      To: TO,
      Body: text,
    }).toString();

    const req = httpsRequest(
      {
        hostname: "api.twilio.com",
        path: `/2010-04-01/Accounts/${SID}/Messages.json`,
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(postData),
          Authorization: AUTH,
        },
      },
      (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () =>
          res.statusCode < 300 ? resolve() : reject(new Error(d))
        );
      }
    );
    req.on("error", reject);
    req.write(postData);
    req.end();
  });
}

function twilioFetchInbound(pageSize = 5) {
  return new Promise((resolve, reject) => {
    const qs = new URLSearchParams({
      From: TO,
      To: FROM,
      PageSize: String(pageSize),
    }).toString();

    const req = httpsRequest(
      {
        hostname: "api.twilio.com",
        path: `/2010-04-01/Accounts/${SID}/Messages.json?${qs}`,
        method: "GET",
        headers: { Authorization: AUTH },
      },
      (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => {
          if (res.statusCode < 300) {
            try {
              resolve(JSON.parse(d).messages || []);
            } catch {
              resolve([]);
            }
          } else reject(new Error(d));
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

// ─── Chunked sending ────────────────────────────────────

function splitText(text, maxLen = 1500) {
  if (text.length <= maxLen) return [text];

  const chunks = [];
  let remaining = text;

  while (remaining.length > maxLen) {
    let splitAt = -1;

    // Try paragraph boundary
    const paraIdx = remaining.lastIndexOf("\n\n", maxLen);
    if (paraIdx > maxLen * 0.3) {
      splitAt = paraIdx + 2;
    } else {
      // Try line boundary
      const lineIdx = remaining.lastIndexOf("\n", maxLen);
      if (lineIdx > maxLen * 0.3) {
        splitAt = lineIdx + 1;
      } else {
        // Try space boundary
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

async function sendChunked(text) {
  const chunks = splitText(text);
  for (let i = 0; i < chunks.length; i++) {
    const prefix = chunks.length > 1 ? `[${i + 1}/${chunks.length}] ` : "";
    await twilioSend(prefix + chunks[i]);
  }
}

// ─── Run Claude ──────────────────────────────────────────

function runClaude(prompt, sessionId, cwd) {
  return new Promise((resolve) => {
    const args = ["-p", prompt, "--output-format", "json"];
    if (sessionId) {
      args.push("--resume", sessionId);
    }
    args.push("--dangerously-skip-permissions");

    // Build env without CLAUDECODE to avoid nested session error
    const childEnv = { ...process.env };
    delete childEnv.CLAUDECODE;

    execFile("claude", args, {
      cwd,
      env: childEnv,
      maxBuffer: 10 * 1024 * 1024, // 10 MB
      timeout: 5 * 60 * 1000, // 5 min
    }, (err, stdout, stderr) => {
      if (err) {
        resolve({
          error: true,
          text: `Error: ${err.message}${stderr ? "\n" + stderr.slice(0, 500) : ""}`,
          sessionId: sessionId,
        });
        return;
      }

      try {
        const json = JSON.parse(stdout);
        const resultText = json.result || json.text || stdout.slice(0, 3000);
        const newSessionId = json.session_id || sessionId;
        const costUsd = json.cost_usd ?? null;
        resolve({
          error: false,
          text: resultText,
          sessionId: newSessionId,
          costUsd,
        });
      } catch {
        // If JSON parsing fails, return raw stdout
        resolve({
          error: false,
          text: stdout.slice(0, 3000) || "(empty response)",
          sessionId: sessionId,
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

async function handleCommand(body) {
  const lower = body.toLowerCase().trim();

  if (lower === "/new") {
    state.currentSessionId = null;
    await twilioSend("Session cleared. Next message starts a fresh conversation.");
    return true;
  }

  if (lower === "/status") {
    const uptime = formatUptime(Date.now() - state.startTime);
    const lines = [
      "*Daemon Status*",
      "",
      `Uptime: ${uptime}`,
      `Session: ${state.currentSessionId ? state.currentSessionId.slice(0, 12) + "..." : "(none)"}`,
      `CWD: ${state.currentCwd}`,
      `Messages processed: ${state.messageCount}`,
      `Queue: ${state.messageQueue.length}`,
      `Processing: ${state.isProcessing ? "yes" : "no"}`,
    ];
    await twilioSend(lines.join("\n"));
    return true;
  }

  if (lower.startsWith("/cd ")) {
    const newPath = body.slice(4).trim();
    if (!newPath) {
      await twilioSend("Usage: /cd <path>");
      return true;
    }
    // Resolve relative to current cwd
    const resolved = newPath.startsWith("/") || newPath.match(/^[A-Za-z]:/)
      ? newPath
      : join(state.currentCwd, newPath);

    if (existsSync(resolved)) {
      state.currentCwd = resolved;
      await twilioSend(`CWD changed to: ${resolved}`);
    } else {
      await twilioSend(`Path not found: ${resolved}`);
    }
    return true;
  }

  if (lower.startsWith("/resume ")) {
    const id = body.slice(8).trim();
    if (!id) {
      await twilioSend("Usage: /resume <session-id>");
      return true;
    }
    state.currentSessionId = id;
    await twilioSend(`Session set to: ${id}`);
    return true;
  }

  if (lower === "/stop") {
    await twilioSend("Daemon shutting down. Goodbye!");
    shutdown();
    return true;
  }

  if (lower === "/help") {
    const lines = [
      "*Available Commands*",
      "",
      "/new — Start fresh conversation",
      "/status — Show daemon status",
      "/cd <path> — Change working directory",
      "/resume <id> — Resume a session",
      "/stop — Shut down daemon",
      "/help — Show this help",
      "",
      "Any other message is sent to Claude as a prompt.",
    ];
    await twilioSend(lines.join("\n"));
    return true;
  }

  return false;
}

// ─── Process message ─────────────────────────────────────

async function processMessage(body) {
  // Check for special commands
  if (body.startsWith("/")) {
    const handled = await handleCommand(body);
    if (handled) return;
  }

  // Send to Claude
  state.messageCount++;
  console.log(`[${new Date().toISOString()}] Sending to Claude: ${body.slice(0, 80)}...`);

  const result = await runClaude(body, state.currentSessionId, state.currentCwd);

  if (!result.error && result.sessionId) {
    state.currentSessionId = result.sessionId;
  }

  // Send response back
  await sendChunked(result.text);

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
    const msg = state.messageQueue.shift();
    try {
      await processMessage(msg);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] processMessage error:`, err.message);
      try {
        await twilioSend(`Error processing message: ${err.message}`);
      } catch {}
    }
  }

  state.isProcessing = false;
}

// ─── Poll loop ───────────────────────────────────────────

async function poll() {
  if (state.shuttingDown) return;

  try {
    const messages = await twilioFetchInbound(5);

    // Process messages oldest-first
    const newMessages = [];
    for (const msg of messages) {
      if (!state.processedSids.has(msg.sid)) {
        state.processedSids.add(msg.sid);
        newMessages.push(msg.body.trim());
      }
    }

    // Reverse so oldest is first (Twilio returns newest first)
    newMessages.reverse();

    for (const body of newMessages) {
      if (!body) continue;
      console.log(`[${new Date().toISOString()}] New message: ${body.slice(0, 80)}`);

      // If processing, send indicator and queue
      if (state.isProcessing) {
        state.messageQueue.push(body);
        try {
          await twilioSend(`_Queued (${state.messageQueue.length} pending). Processing previous message..._`);
        } catch {}
      } else {
        state.messageQueue.push(body);
        drainQueue(); // fire-and-forget; it sets isProcessing
      }
    }
  } catch (err) {
    console.error(`[${new Date().toISOString()}] Poll error:`, err.message);
  }
}

// ─── Prevent processedSids from growing unbounded ────────

function pruneProcessedSids() {
  if (state.processedSids.size > 500) {
    // Keep only the last 100 entries
    const arr = [...state.processedSids];
    state.processedSids = new Set(arr.slice(-100));
  }
}

// ─── Initialize ──────────────────────────────────────────

async function initialize() {
  console.log("WhatsApp Claude Daemon starting...");

  // Snapshot existing messages so we don't replay old ones
  try {
    const existing = await twilioFetchInbound(5);
    for (const msg of existing) {
      state.processedSids.add(msg.sid);
    }
    console.log(`Snapshotted ${existing.length} existing message SIDs`);
  } catch (err) {
    console.error("Warning: could not snapshot existing messages:", err.message);
  }

  // Send startup message
  try {
    await twilioSend(
      [
        "*Claude Daemon Online*",
        "",
        `CWD: ${state.currentCwd}`,
        "Send any message to chat with Claude.",
        "Type /help for commands.",
      ].join("\n")
    );
    console.log("Startup message sent to WhatsApp");
  } catch (err) {
    console.error("Failed to send startup message:", err.message);
  }

  // Start polling
  state.pollTimer = setInterval(() => {
    poll();
    pruneProcessedSids();
  }, 3000);

  console.log("Polling started (3s interval)");
}

// ─── Graceful shutdown ───────────────────────────────────

function shutdown() {
  if (state.shuttingDown) return;
  state.shuttingDown = true;
  console.log("\nShutting down...");

  if (state.pollTimer) clearInterval(state.pollTimer);

  twilioSend("*Claude Daemon Offline*")
    .catch(() => {})
    .finally(() => process.exit(0));

  // Force exit after 5s if send hangs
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
