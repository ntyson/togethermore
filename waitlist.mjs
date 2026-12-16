// Waitlist signups: the landing page form posts to POST /api/waitlist on this server.
//
// Each signup is saved to the `waitlist` table in Postgres (DATABASE_URL). The table is created on first start.
// Signups are also passed on to the old waitlist API the site used before (WAITLIST_FORWARD_URL, default below;
// set it to "off" to stop). With a database, that forward is best effort. Without one, it's the only copy, so its
// answer decides what the visitor sees.
//
// Log lines never include names or emails: only row ids and status codes.
import pg from "pg";

const LEGACY_URL = "https://api.iankoncevich.com/api/waitlist/submit-lead.php";
const FORWARD_URL = forwardUrl(process.env.WAITLIST_FORWARD_URL);
// The origin the old API expects: it was built for browsers on togethermore.ai.
const SITE_ORIGIN = "https://togethermore.ai";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const HELP = ["a-little", "some", "a-lot"];
// The old API requires a `dementia` field. The site never shows that word: it asks how much help they need.
const HELP_TO_LEGACY = { "a-little": "early", some: "middle", "a-lot": "severe" };
const UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];
const MAX_BODY = 16 * 1024;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT = 10; // signups per IP per window

const SCHEMA = `
CREATE TABLE IF NOT EXISTS waitlist (
  id            BIGSERIAL PRIMARY KEY,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  email         TEXT NOT NULL,
  email_key     TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  care_name     TEXT NOT NULL,
  care_age      SMALLINT,
  help          TEXT,
  source        TEXT,
  utm_source    TEXT,
  utm_medium    TEXT,
  utm_campaign  TEXT,
  utm_term      TEXT,
  utm_content   TEXT,
  referrer      TEXT,
  landing_page  TEXT,
  submissions   INTEGER NOT NULL DEFAULT 1,
  forwarded_at  TIMESTAMPTZ
)`;

const INSERT = `
INSERT INTO waitlist (email, email_key, name, care_name, care_age, help, source,
                      utm_source, utm_medium, utm_campaign, utm_term, utm_content, referrer, landing_page)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
ON CONFLICT (email_key) DO UPDATE SET
  email = EXCLUDED.email, name = EXCLUDED.name, care_name = EXCLUDED.care_name, care_age = EXCLUDED.care_age,
  help = EXCLUDED.help, updated_at = now(), submissions = waitlist.submissions + 1
RETURNING id, (xmax = 0) AS created`;

const pool = process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 5000 })
  : null;
pool?.on("error", (err) => console.error("waitlist: idle database connection failed:", err.message));

let schemaReady = null;
function ensureSchema() {
  if (!pool) return Promise.reject(new Error("DATABASE_URL is not set"));
  schemaReady ??= pool.query(SCHEMA).catch((err) => {
    schemaReady = null; // try again on the next signup
    throw err;
  });
  return schemaReady;
}

export function startWaitlist() {
  const forwardNote = FORWARD_URL ? `also forwarded to ${new URL(FORWARD_URL).host}` : "not forwarded";
  if (pool) {
    ensureSchema().then(
      () => console.log(`waitlist: saving signups to Postgres (${forwardNote})`),
      (err) => console.error("waitlist: can't reach the database yet:", err.message),
    );
  } else if (FORWARD_URL) {
    console.warn(`waitlist: DATABASE_URL is not set, so signups are only sent to ${new URL(FORWARD_URL).host}`);
  } else {
    console.error("waitlist: DATABASE_URL is not set and forwarding is off, so signups can't be saved");
  }
}

export async function closeWaitlist() {
  await pool?.end().catch(() => {});
}

// GET /api/waitlist/count: the number of signups, for the "Join N families" line and the founding counter.
// Cached for a minute so page views don't each hit the database.
let countCache = { at: 0, value: null, pending: null };
export async function handleWaitlistCount(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET");
    return send(res, 405, { count: null });
  }
  // No number to show is a normal state (no database yet), not an error: answer 200 with count null.
  if (!pool) return send(res, 200, { count: null });
  if (Date.now() - countCache.at > 60_000) {
    countCache.pending ??= ensureSchema()
      .then(() => pool.query("SELECT count(*)::int AS n FROM waitlist"))
      .then(({ rows }) => { countCache.at = Date.now(); countCache.value = rows[0].n; })
      .catch((err) => console.error("waitlist: couldn't count signups:", err.message))
      .finally(() => { countCache.pending = null; });
    await countCache.pending;
  }
  if (countCache.value === null) return send(res, 200, { count: null });
  return send(res, 200, { count: countCache.value }, { "Cache-Control": "public, max-age=60" });
}

/** Handles POST /api/waitlist. */
export async function handleWaitlist(req, res) {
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
    if (err.status === 413) return send(res, 413, { success: false, error: "That's too much data." });
    return send(res, 400, { success: false, error: "Something went wrong. Please try again." });
  }
  if (!input || typeof input !== "object") return send(res, 400, { success: false, error: "Something went wrong." });

  // Honeypot: people never fill the hidden "website" field. Tell bots it worked and save nothing.
  if (text(input.website, 200)) return send(res, 200, { success: true });

  const signup = clean(input);
  const fields = validate(signup);
  if (Object.keys(fields).length) return send(res, 400, { success: false, error: "Please check the highlighted fields.", fields });

  if (pool) {
    try {
      await ensureSchema();
      const { rows } = await pool.query(INSERT, [
        signup.email, signup.email.toLowerCase(), signup.name, signup.careName, signup.careAge, signup.help,
        signup.source, ...UTM.map((k) => signup[k]), signup.referrer, signup.landingPage,
      ]);
      const { id, created } = rows[0];
      console.log(`waitlist: ${created ? "new signup" : "repeat signup"} #${id}`);
      if (created && countCache.value !== null) countCache.value += 1;
      send(res, 200, { success: true });
      if (FORWARD_URL) {
        forward(signup).then(
          (r) => {
            if (r.ok) return pool.query("UPDATE waitlist SET forwarded_at = now() WHERE id = $1", [id]);
            console.warn(`waitlist: forward of #${id} was refused (HTTP ${r.status})`);
          },
        ).catch((err) => console.warn(`waitlist: forward of #${id} failed:`, err.message));
      }
      return;
    } catch (err) {
      console.error("waitlist: couldn't save a signup to the database:", err.message);
      if (!FORWARD_URL) return send(res, 503, { success: false, error: "Something went wrong on our side. Please try again in a minute." });
      // Fall through: the forward keeps the signup from being lost.
    }
  }

  if (!FORWARD_URL) {
    return send(res, 503, { success: false, error: "Signups aren't open right now. Please try again soon." });
  }
  try {
    const r = await forward(signup);
    if (r.ok) return send(res, 200, { success: true });
    console.warn(`waitlist: forward was refused (HTTP ${r.status})`);
    const theirFields = r.json && typeof r.json.fields === "object" && r.json.fields ? r.json.fields : null;
    if (theirFields) {
      const mapped = {};
      for (const [k, v] of Object.entries(theirFields)) mapped[k === "dementia" ? "help" : k] = String(v);
      return send(res, 400, { success: false, error: text(r.json.error, 300) || "Please check the highlighted fields.", fields: mapped });
    }
    return send(res, 502, { success: false, error: text(r.json?.error, 300) || "Something went wrong. Please try again." });
  } catch (err) {
    console.warn("waitlist: forward failed:", err.message);
    return send(res, 502, { success: false, error: "Something went wrong. Please try again." });
  }
}

function clean(input) {
  const attr = input.attribution && typeof input.attribution === "object" ? input.attribution : {};
  const age = text(input.careAge, 10);
  const ageNum = Number(age);
  const signup = {
    name: text(input.name, 200),
    email: text(input.email, 254),
    careName: text(input.careName, 200),
    careAgeRaw: age,
    careAge: age !== "" && Number.isInteger(ageNum) && ageNum >= 0 && ageNum <= 120 ? ageNum : null,
    help: text(input.help, 20),
    openedAt: Number.isFinite(Number(input.openedAt)) ? Number(input.openedAt) : 0,
    source: text(input.source, 40) || null,
    referrer: text(attr.referrer, 500) || null,
    landingPage: text(attr.landingPage, 500) || null,
  };
  for (const k of UTM) signup[k] = text(attr[k], 200) || null;
  return signup;
}

// Same rules and messages as public/js/waitlist.js.
function validate(s) {
  const errors = {};
  if (s.name.length < 2) errors.name = "Please enter your name.";
  if (!s.email) errors.email = "Please enter your email.";
  else if (!EMAIL_RE.test(s.email)) errors.email = "Please enter a valid email address.";
  if (s.careName.length < 2) errors.careName = "Please enter their name.";
  if (s.careAgeRaw === "") errors.careAge = "Enter their age.";
  else if (s.careAge === null) errors.careAge = "Enter 0–120.";
  if (!HELP.includes(s.help)) errors.help = "Please choose one.";
  return errors;
}

async function forward(s) {
  const res = await fetch(FORWARD_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Origin: SITE_ORIGIN, Referer: `${SITE_ORIGIN}/` },
    body: JSON.stringify({
      name: s.name,
      email: s.email,
      careName: s.careName,
      careAge: String(s.careAge),
      dementia: HELP_TO_LEGACY[s.help],
      website: "",
      openedAt: s.openedAt,
    }),
    signal: AbortSignal.timeout(8000),
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok && json?.success === true, status: res.status, json };
}

function forwardUrl(value) {
  const v = (value ?? "").trim();
  if (!v) return LEGACY_URL;
  if (/^(off|false|none|0)$/i.test(v)) return null;
  try {
    return new URL(v).href;
  } catch {
    console.error("waitlist: WAITLIST_FORWARD_URL isn't a valid URL, so forwarding is off");
    return null;
  }
}

/** A trimmed single-line string of at most `max` characters ("" for anything else). */
function text(value, max) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"]) > MAX_BODY) {
      req.resume();
      return reject(Object.assign(new Error("body too large"), { status: 413 }));
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_BODY) reject(Object.assign(new Error("body too large"), { status: 413 }));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

// Railway's proxy appends the caller's address, so the last X-Forwarded-For entry is the one to trust.
function clientIp(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  return xff.at(-1) || req.socket.remoteAddress || "unknown";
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

function send(res, status, body, headers = {}) {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}
