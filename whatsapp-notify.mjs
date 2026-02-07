import { readFileSync, existsSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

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
  process.exit(1);
}

const SID = env.TWILIO_ACCOUNT_SID;
const TOKEN = env.TWILIO_AUTH_TOKEN;
const FROM = env.TWILIO_WHATSAPP_FROM;
const TO = env.WHATSAPP_TO;
if (!SID || !TOKEN || !FROM || !TO) process.exit(1);

const AUTH = "Basic " + Buffer.from(`${SID}:${TOKEN}`).toString("base64");

// ─── Read stdin ──────────────────────────────────────────
let hookInput = {};
try {
  hookInput = JSON.parse(readFileSync(0, "utf-8"));
} catch {}

// ─── Route by hook event ─────────────────────────────────
const hookEvent = hookInput.hook_event_name || "";

if (hookEvent === "PreToolUse") {
  await handlePreToolUse();
} else {
  await handleNotification();
}

// ═════════════════════════════════════════════════════════
//  PreToolUse — two-way WhatsApp approval
// ═════════════════════════════════════════════════════════
async function handlePreToolUse() {
  // Only activate when remote mode is ON
  if (!existsSync(join(__dirname, ".remote"))) return; // abstain → normal flow

  const toolName = hookInput.tool_name || "Unknown";
  const toolInput = hookInput.tool_input || {};

  // Only prompt for tools that typically need permission
  const NEEDS_APPROVAL = new Set(["Bash", "Write", "Edit"]);
  if (!NEEDS_APPROVAL.has(toolName)) return; // abstain for safe tools

  const sessionId = hookInput.session_id?.slice(0, 8) || "?";

  // Build a human-readable summary of what Claude wants to do
  let detail = "";
  if (toolName === "Bash") {
    detail = toolInput.command || "(no command)";
  } else if (toolName === "Write") {
    detail = `Create/overwrite ${toolInput.file_path || "?"}`;
  } else if (toolName === "Edit") {
    detail = `Edit ${toolInput.file_path || "?"}`;
  }

  // Truncate long details for WhatsApp readability
  if (detail.length > 500) detail = detail.slice(0, 497) + "...";

  const body = [
    `*Claude wants to use ${toolName}*`,
    "",
    "```",
    detail,
    "```",
    "",
    "Reply *1* to Allow, *2* to Deny",
    `_Session ${sessionId}_`,
  ].join("\n");

  // Snapshot the latest inbound message SID so we only accept NEW replies
  let lastSid = null;
  try {
    const latest = await twilioFetchInbound();
    if (latest) lastSid = latest.sid;
  } catch {}

  // Send WhatsApp
  await twilioSend(body);
  process.stderr.write("WhatsApp approval request sent. Waiting for reply...\n");

  // Poll for reply (4.5 min max — hook timeout is 5 min)
  const reply = await pollReply(lastSid, 3000, 270000);

  if (reply !== null) {
    const decision = reply === "1" ? "allow" : "deny";
    const reason =
      reply === "1" ? "Approved via WhatsApp" : "Denied via WhatsApp";
    process.stderr.write(`WhatsApp reply: ${reply} → ${decision}\n`);

    // Return decision to Claude Code via stdout
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: decision,
          permissionDecisionReason: reason,
        },
      })
    );
  } else {
    process.stderr.write(
      "No WhatsApp reply (timeout). Falling back to terminal prompt.\n"
    );
    // Output nothing → abstain → normal permission flow
  }
}

// ═════════════════════════════════════════════════════════
//  Notification — one-way WhatsApp alert
// ═════════════════════════════════════════════════════════
async function handleNotification() {
  const sessionId = hookInput.session_id?.slice(0, 8) || "unknown";
  const title = hookInput.title || "";
  const message = hookInput.message || "";

  let body = "";
  if (title) body += `*${title}*\n\n`;
  if (message) body += message;
  if (!title && !message) body = "Claude Code needs your input";
  body += `\n\n_Session ${sessionId}_`;

  await twilioSend(body);
  process.stderr.write("WhatsApp notification sent.\n");
}

// ═════════════════════════════════════════════════════════
//  Twilio helpers
// ═════════════════════════════════════════════════════════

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

function twilioFetchInbound() {
  return new Promise((resolve, reject) => {
    // Inbound messages: FROM = user's number, TO = Twilio's number
    const qs = new URLSearchParams({
      From: TO,
      To: FROM,
      PageSize: "1",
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
              resolve(JSON.parse(d).messages?.[0] || null);
            } catch {
              resolve(null);
            }
          } else reject(new Error(d));
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function pollReply(lastSid, intervalMs, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const msg = await twilioFetchInbound();
      if (msg && msg.sid !== lastSid) {
        return msg.body.trim();
      }
    } catch {}
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}
