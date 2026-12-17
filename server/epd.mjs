// Easy Pay Direct (EPD) Commerce API: https://docs.epd.com. One REST base URL, https://api.epd.com/v1; the key decides
// sandbox or live (epd_test_… / epd_live_…, restricted keys epd_restricted_sk_test_… / …_live_…).
//
// Variables (site service):
//   EPD_SECRET_KEY        server-side secret key (epd_live_sk_… in production)
//   EPD_PUBLISHABLE_KEY   browser key for EPD Elements, the secure card field (epd_live_pk_…); it can only tokenize a card
//   EPD_WEBHOOK_SECRET    the webhook endpoint's signing secret (whsec_…), for POST /api/epd/webhook
// For tests only: EPD_API_BASE points the client at a fake EPD (e.g. http://localhost:4400), and EPD_JS_URL serves a
// fake epd.js to the browser.
import crypto from "node:crypto";

const SECRET_KEY = (process.env.EPD_SECRET_KEY || "").trim();
export const PUBLISHABLE_KEY = (process.env.EPD_PUBLISHABLE_KEY || "").trim();
export const WEBHOOK_SECRET = (process.env.EPD_WEBHOOK_SECRET || "").trim();
export const JS_URL = process.env.EPD_JS_URL || "https://js.epd.com/element/v1/epd.js";
const BASE = `${(process.env.EPD_API_BASE || "https://api.epd.com").replace(/\/+$/, "")}/v1`;
const VERSION = "2026-02-11"; // the API version these calls were written against (EPD-Version header)

export const configured = () => Boolean(SECRET_KEY);

/** "test", "live" or null, from a key's prefix. */
export function keyMode(key) {
  if (/^epd_(test|restricted_sk_test)_/.test(key)) return "test";
  if (/^epd_(live|restricted_sk_live)_/.test(key)) return "live";
  return null;
}
export const mode = () => keyMode(SECRET_KEY);

/** A setup problem an admin should fix, or null. */
export function keyProblem() {
  if (!SECRET_KEY) return null;
  if (!keyMode(SECRET_KEY) || /_pk_/.test(SECRET_KEY)) return "EPD_SECRET_KEY doesn't look like an EPD secret key (epd_live_sk_… or epd_test_sk_…).";
  if (PUBLISHABLE_KEY && !/_pk_/.test(PUBLISHABLE_KEY)) return "EPD_PUBLISHABLE_KEY should be a publishable key (epd_live_pk_… or epd_test_pk_…), not a secret key.";
  if (PUBLISHABLE_KEY && keyMode(PUBLISHABLE_KEY) !== keyMode(SECRET_KEY)) {
    return `EPD_SECRET_KEY is a ${keyMode(SECRET_KEY)} key but EPD_PUBLISHABLE_KEY is a ${keyMode(PUBLISHABLE_KEY) || "unknown"} key. Use two keys from the same company (live for real payments, the Demo Company for testing).`;
  }
  return null;
}

export class EpdError extends Error {
  constructor(status, body, fallback) {
    const e = body?.error || {};
    super(e.message || fallback || `EPD returned HTTP ${status}`);
    this.name = "EpdError";
    this.status = status;
    this.code = e.code || null;
    this.type = e.type || null;
    this.param = e.param || null;
    this.fieldErrors = e.field_errors || [];
    this.requestId = e.request_id || null;
  }
  /** For logs: never includes card data (EPD doesn't return any). */
  describe() {
    return `${this.status}${this.code ? ` ${this.code}` : ""}: ${this.message}${this.requestId ? ` (request ${this.requestId})` : ""}`;
  }
}

/**
 * Calls the EPD API and returns the parsed JSON. `key` is the X-EPD-Idempotency-Key for writes (16–64 letters, digits,
 * - and _; EPD keeps it for 24 hours): a retry with the same key returns the first result instead of charging twice.
 * Network failures and 5xx answers are retried once, only when that's safe (reads, or writes with a key).
 */
export async function epd(method, path, { body, query, key } = {}) {
  if (!SECRET_KEY) throw new EpdError(503, null, "EPD isn't set up (EPD_SECRET_KEY).");
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  const headers = { Authorization: `Bearer ${SECRET_KEY}`, "EPD-Version": VERSION, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (key) headers["X-EPD-Idempotency-Key"] = key;
  const safeToRetry = method === "GET" || Boolean(key);
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(25_000) });
    } catch (err) {
      if (safeToRetry && attempt === 0) { await sleep(1000); continue; }
      throw Object.assign(new EpdError(502, null, `Couldn't reach EPD: ${err.message}`), { network: true });
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (res.ok) return data;
    if (res.status >= 500 && safeToRetry && attempt === 0) { await sleep(1000); continue; }
    throw new EpdError(res.status, data);
  }
}

/** Every item of a list endpoint (cursor pagination), up to `max`. */
export async function listAll(path, query = {}, max = 1000) {
  const out = [];
  let after;
  for (;;) {
    const page = await epd("GET", path, { query: { ...query, limit: 100, starting_after: after } });
    const data = Array.isArray(page?.data) ? page.data : [];
    out.push(...data);
    if (!page?.has_more || !data.length || out.length >= max) return out;
    after = data[data.length - 1].id;
  }
}

/**
 * Checks an EPD-Signature header ("t=<unix seconds>,v1=<hex HMAC-SHA256 of `${t}.${raw body}`>") against the signing
 * secret, rejecting anything more than 5 minutes off. During a secret rotation the header may carry several v1 values.
 */
export function verifySignature(rawBody, header, secret = WEBHOOK_SECRET, now = Date.now()) {
  if (!secret || !header) return false;
  let t = null;
  const sigs = [];
  for (const part of String(header).split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = Number(v);
    else if (k === "v1") sigs.push(v);
  }
  if (!Number.isFinite(t) || !sigs.length || Math.abs(now / 1000 - t) > 300) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${t}.`).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  return sigs.some((s) => {
    const b = Buffer.from(s);
    return b.length === a.length && crypto.timingSafeEqual(a, b);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
