// "Ask a question" form: POST /api/questions saves a visitor's question to the `questions` table (see db.mjs).
// Nothing is emailed: read new questions with the SQL in README.md (Questions) and reply from hello@togethermore.ai.
// Without a database the form can't keep the question, so it tells the visitor to email us instead.
//
// Log lines never include names, emails or messages: only row ids.
import { pool, query } from "./db.mjs";
import { text, readBody, clientIp, send } from "./waitlist.mjs";

export const TOPICS = ["offer", "pricing", "product", "other"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];
const MAX_MESSAGE = 4000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT = 5; // questions per IP per window
const EMAIL_US = "Please email us at hello@togethermore.ai instead.";

const INSERT = `
INSERT INTO questions (name, email, topic, message, source,
                       utm_source, utm_medium, utm_campaign, utm_term, utm_content, referrer, landing_page)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
RETURNING id`;

/** Handles POST /api/questions. */
export async function handleQuestion(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return send(res, 405, { success: false, error: "Method not allowed." });
  }
  if (rateLimited(clientIp(req))) {
    return send(res, 429, { success: false, error: "Too many tries. Please wait a few minutes and try again." });
  }

  let input;
  try {
    input = JSON.parse(await readBody(req));
  } catch (err) {
    if (err.status === 413) return send(res, 413, { success: false, error: "That message is too long." });
    return send(res, 400, { success: false, error: "Something went wrong. Please try again." });
  }
  if (!input || typeof input !== "object") return send(res, 400, { success: false, error: "Something went wrong." });

  // Honeypot: people never fill the hidden "website" field. Tell bots it worked and save nothing.
  if (text(input.website, 200)) return send(res, 200, { success: true });

  const attr = input.attribution && typeof input.attribution === "object" ? input.attribution : {};
  const q = {
    name: text(input.name, 200),
    email: text(input.email, 254),
    topic: text(input.topic, 20),
    message: message(input.message),
    source: text(input.source, 40) || null,
    referrer: text(attr.referrer, 500) || null,
    landingPage: text(attr.landingPage, 500) || null,
  };
  for (const k of UTM) q[k] = text(attr[k], 200) || null;

  const fields = validate(q);
  if (Object.keys(fields).length) return send(res, 400, { success: false, error: "Please check the highlighted fields.", fields });

  if (!pool) return send(res, 503, { success: false, error: `We can't take questions here right now. ${EMAIL_US}` });
  try {
    const { rows } = await query(INSERT, [
      q.name, q.email, q.topic, q.message, q.source, ...UTM.map((k) => q[k]), q.referrer, q.landingPage,
    ]);
    console.log(`questions: new question #${rows[0].id}`);
    return send(res, 200, { success: true });
  } catch (err) {
    console.error("questions: couldn't save a question:", err.message);
    return send(res, 503, { success: false, error: `Something went wrong on our side. ${EMAIL_US}` });
  }
}

// Same rules and messages as public/js/questions.js.
function validate(q) {
  const errors = {};
  if (q.name.length < 2) errors.name = "Please enter your name.";
  if (!q.email) errors.email = "Please enter your email.";
  else if (!EMAIL_RE.test(q.email)) errors.email = "Please enter a valid email address.";
  if (!TOPICS.includes(q.topic)) errors.topic = "Please choose one.";
  if (q.message.length < 5) errors.message = "Please type your question.";
  return errors;
}

/** The message, with line breaks kept but other control characters removed. */
function message(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, " ").trim().slice(0, MAX_MESSAGE);
}

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > RATE_LIMIT;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of hits) if (times.every((t) => now - t >= RATE_WINDOW_MS)) hits.delete(ip);
}, RATE_WINDOW_MS).unref();
