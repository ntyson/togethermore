// "Request more info" live chat. A visitor gives their name, email and topic, then chats. The AI assistant (chat-ai.mjs)
// answers first; a person can read every chat in /admin, take one over (the AI then stops) or hand it back.
// Everything is saved: `chats` (one row per conversation) and `chat_messages` (every message, role visitor/ai/agent/system).
//
// Visitor API (the chat's id plus a secret token the browser keeps, sent as X-Chat-Token):
//   POST /api/chat                 start: { name, email, topic, message } → { chatId, token }
//   GET  /api/chat/:id?after=N     new messages since id N, the chat's mode and whether a reply is being written
//   POST /api/chat/:id/messages    { body } → the saved message
// Admin API (behind the /admin password, see adminAuth):
//   GET  /admin/api/chats                 the latest chats, newest activity first
//   GET  /admin/api/chats/:id?after=N     one chat and its messages (marks them seen)
//   POST /admin/api/chats/:id/messages    { body }: reply as the team (takes the chat over from the AI)
//   POST /admin/api/chats/:id/mode        { mode: "human" | "ai" }: take over without a message, or hand back to the AI
//   POST /admin/api/chats/:id/handled     { handled: true | false }: clear or set the "needs a person" flag
//
// Log lines never include names, emails or message text: only chat ids.
import crypto from "node:crypto";
import { pool, query } from "./db.mjs";
import { text, clientIp, send } from "./waitlist.mjs";
import { aiEnabled, aiReply, isApiError } from "./chat-ai.mjs";

const TOPICS = ["offer", "pricing", "product", "other"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];
const MAX_MESSAGE = 2000;
const MAX_VISITOR_MESSAGES = 40; // per chat; after that the AI stops and the team follows up
const EMAIL_US = "Please email us at hello@togethermore.ai instead.";
const generating = new Set(); // chat ids with an AI reply being written
const rerun = new Set(); // chat ids that got another visitor message while the AI was writing

/* ---------------- Visitor ---------------- */

export async function startChat(req, res) {
  if (limited(`start:${clientIp(req)}`, 6)) return send(res, 429, { success: false, error: "Too many tries. Please wait a few minutes and try again." });
  const input = req.body && typeof req.body === "object" ? req.body : {};
  if (text(input.website, 200)) return send(res, 200, { success: true, chatId: "0", token: "" }); // honeypot
  const attr = input.attribution && typeof input.attribution === "object" ? input.attribution : {};
  const c = {
    name: text(input.name, 200),
    email: text(input.email, 254),
    topic: text(input.topic, 20),
    message: body(input.message),
    source: text(input.source, 40) || null,
    referrer: text(attr.referrer, 500) || null,
    landingPage: text(attr.landingPage, 500) || null,
  };
  for (const k of UTM) c[k] = text(attr[k], 200) || null;

  const fields = {};
  if (!TOPICS.includes(c.topic)) fields.topic = "Please choose one.";
  if (c.message.length < 2) fields.message = "Please type your question.";
  if (c.name.length < 2) fields.name = "Please enter your name.";
  if (!c.email) fields.email = "Please enter your email.";
  else if (!EMAIL_RE.test(c.email)) fields.email = "Please enter a valid email address.";
  if (Object.keys(fields).length) return send(res, 400, { success: false, error: "Please check the highlighted fields.", fields });

  if (!pool) return send(res, 503, { success: false, error: `Chat isn't available right now. ${EMAIL_US}` });
  const token = crypto.randomBytes(24).toString("base64url");
  let chatId;
  try {
    const { rows } = await query(
      `INSERT INTO chats (token_hash, name, email, topic, needs_human, source,
                          utm_source, utm_medium, utm_campaign, utm_term, utm_content, referrer, landing_page)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
      [hash(token), c.name, c.email, c.topic, !aiEnabled, c.source, ...UTM.map((k) => c[k]), c.referrer, c.landingPage],
    );
    chatId = rows[0].id;
    await addMessage(chatId, "visitor", c.message);
  } catch (err) {
    console.error("chat: couldn't start a chat:", err.message);
    return send(res, 503, { success: false, error: `Something went wrong on our side. ${EMAIL_US}` });
  }
  console.log(`chat: new chat #${chatId}`);
  send(res, 200, { success: true, chatId: String(chatId), token });

  if (aiEnabled) respond(chatId);
  else {
    const first = c.name.split(/\s+/)[0];
    await addMessage(chatId, "system", `Thanks, ${first}. Someone from our team will reply here as soon as they can. If you leave, we'll answer by email at ${c.email}.`).catch(logDbError);
  }
}

export async function pollChat(req, res) {
  const chat = await visitorChat(req, res);
  if (!chat) return;
  const after = Number(req.query.after) || 0;
  const { rows } = await query(
    "SELECT id, created_at, role, body FROM chat_messages WHERE chat_id = $1 AND id > $2 ORDER BY id LIMIT 200",
    [chat.id, after],
  );
  send(res, 200, {
    success: true, mode: chat.mode, ai: aiEnabled, typing: generating.has(String(chat.id)), messages: rows.map(publicMessage),
  });
}

export async function postVisitorMessage(req, res) {
  const chat = await visitorChat(req, res);
  if (!chat) return;
  if (limited(`msg:${clientIp(req)}`, 60)) return send(res, 429, { success: false, error: "You're sending messages very fast. Please wait a moment." });
  const msg = body(req.body?.body);
  if (!msg) return send(res, 400, { success: false, error: "Please type a message." });

  const { rows: count } = await query("SELECT count(*)::int AS n FROM chat_messages WHERE chat_id = $1 AND role = 'visitor'", [chat.id]);
  const saved = await addMessage(chat.id, "visitor", msg);
  send(res, 200, { success: true, message: publicMessage(saved) });

  if (count[0].n + 1 >= MAX_VISITOR_MESSAGES) {
    if (count[0].n + 1 === MAX_VISITOR_MESSAGES) {
      await query("UPDATE chats SET needs_human = true WHERE id = $1", [chat.id]).catch(logDbError);
      await addMessage(chat.id, "system", `Thanks for all your questions. Someone from our team will pick this up and reply here or by email at ${chat.email}.`).catch(logDbError);
    }
    return;
  }
  if (chat.mode === "ai" && aiEnabled) respond(chat.id);
}

/** Writes the AI's next reply in the background. One at a time per chat; a message sent meanwhile gets answered after. */
async function respond(chatId) {
  const key = String(chatId);
  if (generating.has(key)) { rerun.add(key); return; }
  generating.add(key);
  try {
    do {
      rerun.delete(key);
      const { rows: [chat] } = await query("SELECT id, name, topic, mode FROM chats WHERE id = $1", [chatId]);
      if (!chat || chat.mode !== "ai") break;
      const { rows } = await query("SELECT role, body FROM chat_messages WHERE chat_id = $1 ORDER BY id", [chatId]);
      const last = rows.filter((r) => r.role !== "system").at(-1);
      if (!last || last.role !== "visitor") break;
      let reply;
      try {
        reply = await aiReply(chat, rows);
      } catch (err) {
        console.error(`chat: AI reply for #${chatId} failed:`, isApiError(err) ? `HTTP ${err.status}` : err.message);
        await query("UPDATE chats SET needs_human = true WHERE id = $1", [chatId]);
        await addMessage(chatId, "system", "Our assistant can't answer right now. Someone from our team will reply here or by email soon.");
        break;
      }
      // A person may have taken over while the AI was writing: then their reply wins.
      const { rows: [now] } = await query("SELECT mode FROM chats WHERE id = $1", [chatId]);
      if (now?.mode !== "ai") break;
      await addMessage(chatId, "ai", reply.text);
      if (reply.handoff) await query("UPDATE chats SET needs_human = true WHERE id = $1", [chatId]);
    } while (rerun.has(key));
  } catch (err) {
    logDbError(err);
  } finally {
    generating.delete(key);
    rerun.delete(key);
  }
}

async function visitorChat(req, res) {
  const id = Number(req.params.id);
  const token = String(req.get("x-chat-token") || "");
  if (!pool) { send(res, 503, { success: false, error: `Chat isn't available right now. ${EMAIL_US}` }); return null; }
  if (!Number.isSafeInteger(id) || id <= 0 || !token) { send(res, 404, { success: false, error: "Chat not found." }); return null; }
  const { rows } = await query("SELECT id, mode, email, token_hash FROM chats WHERE id = $1", [id]);
  const chat = rows[0];
  if (!chat || !safeEqual(chat.token_hash, hash(token))) { send(res, 404, { success: false, error: "Chat not found." }); return null; }
  return chat;
}

/* ---------------- Admin ---------------- */

/** HTTP Basic auth for /admin: any username, the password in ADMIN_PASSWORD. Without it, /admin is closed. */
export function adminAuth(req, res, next) {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Cache-Control", "no-store");
  const password = process.env.ADMIN_PASSWORD || "";
  if (!password) return res.status(503).type("text").send("The chat inbox is off: set ADMIN_PASSWORD on the site's Railway service.");
  const [scheme, encoded] = String(req.get("authorization") || "").split(" ");
  const given = scheme === "Basic" && encoded ? Buffer.from(encoded, "base64").toString("utf8").split(":").slice(1).join(":") : "";
  if (given && safeEqual(hash(given), hash(password))) return next();
  if (limited(`admin:${clientIp(req)}`, 30)) return res.status(429).type("text").send("Too many tries. Please wait a few minutes.");
  res.setHeader("WWW-Authenticate", 'Basic realm="TogetherMore chat inbox", charset="UTF-8"');
  res.status(401).type("text").send("Password required.");
}

export async function adminListChats(_req, res) {
  if (!pool) return send(res, 503, { error: "DATABASE_URL is not set." });
  const { rows } = await query(`
    SELECT c.id, c.created_at, c.name, c.email, c.topic, c.mode, c.needs_human, c.source,
           m.created_at AS last_at, m.role AS last_role, left(m.body, 140) AS last_body,
           (SELECT count(*)::int FROM chat_messages u WHERE u.chat_id = c.id AND u.role = 'visitor' AND u.id > c.admin_seen_id) AS unread
    FROM chats c
    JOIN LATERAL (SELECT created_at, role, body FROM chat_messages WHERE chat_id = c.id ORDER BY id DESC LIMIT 1) m ON true
    ORDER BY m.created_at DESC
    LIMIT 200`);
  send(res, 200, { chats: rows, aiEnabled });
}

export async function adminGetChat(req, res) {
  const chat = await adminChat(req, res);
  if (!chat) return;
  const after = Number(req.query.after) || 0;
  const { rows } = await query("SELECT id, created_at, role, body FROM chat_messages WHERE chat_id = $1 AND id > $2 ORDER BY id", [chat.id, after]);
  if (rows.length) await query("UPDATE chats SET admin_seen_id = GREATEST(admin_seen_id, $2) WHERE id = $1", [chat.id, rows.at(-1).id]);
  delete chat.token_hash;
  send(res, 200, { chat, typing: generating.has(String(chat.id)), messages: rows });
}

export async function adminPostMessage(req, res) {
  const chat = await adminChat(req, res);
  if (!chat) return;
  const msg = body(req.body?.body);
  if (!msg) return send(res, 400, { error: "Type a message." });
  if (chat.mode !== "human") await takeOver(chat.id);
  const saved = await addMessage(chat.id, "agent", msg);
  await query("UPDATE chats SET needs_human = false WHERE id = $1", [chat.id]);
  console.log(`chat: team replied in #${chat.id}`);
  send(res, 200, { message: saved });
}

export async function adminSetMode(req, res) {
  const chat = await adminChat(req, res);
  if (!chat) return;
  const mode = req.body?.mode;
  if (mode !== "human" && mode !== "ai") return send(res, 400, { error: "mode must be human or ai." });
  if (mode === chat.mode) return send(res, 200, { mode });
  if (mode === "human") await takeOver(chat.id);
  else {
    await query("UPDATE chats SET mode = 'ai', updated_at = now() WHERE id = $1", [chat.id]);
    await addMessage(chat.id, "system", aiEnabled
      ? "You're chatting with our AI assistant again. Our team can still read this chat."
      : "Our team has stepped away. We'll reply here or by email soon.");
  }
  send(res, 200, { mode });
}

export async function adminSetHandled(req, res) {
  const chat = await adminChat(req, res);
  if (!chat) return;
  await query("UPDATE chats SET needs_human = $2 WHERE id = $1", [chat.id, !req.body?.handled]);
  send(res, 200, { needs_human: !req.body?.handled });
}

async function takeOver(chatId) {
  await query("UPDATE chats SET mode = 'human', updated_at = now() WHERE id = $1", [chatId]);
  await addMessage(chatId, "system", "A person from the TogetherMore team joined the chat.");
}

async function adminChat(req, res) {
  if (!pool) { send(res, 503, { error: "DATABASE_URL is not set." }); return null; }
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { send(res, 404, { error: "Chat not found." }); return null; }
  const { rows } = await query("SELECT * FROM chats WHERE id = $1", [id]);
  if (!rows[0]) { send(res, 404, { error: "Chat not found." }); return null; }
  return rows[0];
}

/* ---------------- Helpers ---------------- */

async function addMessage(chatId, role, msg) {
  const { rows } = await query(
    "INSERT INTO chat_messages (chat_id, role, body) VALUES ($1, $2, $3) RETURNING id, created_at, role, body",
    [chatId, role, msg],
  );
  await query("UPDATE chats SET updated_at = now() WHERE id = $1", [chatId]);
  return rows[0];
}

function publicMessage(m) {
  return { id: String(m.id), at: m.created_at, role: m.role, body: m.body };
}

/** A message: line breaks kept, other control characters removed, at most MAX_MESSAGE characters. */
function body(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, MAX_MESSAGE);
}

function hash(s) {
  return crypto.createHash("sha256").update(s).digest("hex");
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function logDbError(err) {
  console.error("chat: database error:", err.message);
}

const WINDOW_MS = 10 * 60 * 1000;
const hits = new Map();
function limited(key, max) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(key, recent);
  return recent.length > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, times] of hits) if (times.every((t) => now - t >= WINDOW_MS)) hits.delete(k);
}, WINDOW_MS).unref();
