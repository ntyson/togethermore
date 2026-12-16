// Spend monitor: a meter for every paid call we make, plus live account status from each provider.
//
// Every billable action is appended to DATA_DIR/usage/YYYY-MM.jsonl as one small event:
//   { t, p: provider, k: kind, n: units, clone, owner, ...details }
// Costs are worked out when the dashboard reads the events, from the rates in rates.json, so editing
// a rate re-prices the history. Claude is priced from its token counts and the model that served it.
import fs from "node:fs/promises";
import fsSync from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { getSetting, setSetting } from "./db.js";

// Claude list prices, USD per million tokens (input, output, cache read, cache write).
export const CLAUDE_PRICES = {
  "claude-fable-5-2": { in: 8, out: 40, cr: 0.2, cw: 10 },
  "claude-opus-5-5": { in: 4, out: 20, cr: 0.2, cw: 5 },
  "claude-opus-5-5 (fast)": { in: 8, out: 40, cr: 0.4, cw: 10 }, // fast mode: 2x
  "claude-opus-5": { in: 5, out: 25, cr: 0.5, cw: 6.25 },
  "claude-opus-4-8": { in: 5, out: 25, cr: 0.5, cw: 6.25 },
  "claude-opus-4-7": { in: 5, out: 25, cr: 0.5, cw: 6.25 },
  "claude-opus-4-6": { in: 5, out: 25, cr: 0.5, cw: 6.25 },
  "claude-sonnet-5-5": { in: 2, out: 10, cr: 0.1, cw: 2.5 },
  "claude-sonnet-5": { in: 2, out: 10, cr: 0.2, cw: 2.5 },
  "claude-sonnet-4-6": { in: 3, out: 15, cr: 0.3, cw: 3.75 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cr: 0.01, cw: 0.125 },
  "claude-haiku-4-5": { in: 1, out: 5, cr: 0.1, cw: 1.25 },
};

// Per-unit rates for the providers whose price depends on the plan. Starting points only: the
// admin dashboard lets you set them to your own plan's overage rates.
export const DEFAULT_RATES = {
  elevenlabs: { ttsPer1kChars: 0.11, sttPerHour: 0.4, perVoiceClone: 0, planMonthly: 0 },
  anam: { perMinute: 0.16, perAvatar: 0, planMonthly: 0 },
  tavus: { perMinute: 0.32, perFaceTraining: 0, planMonthly: 0 },
  simli: { perMinute: 0.05, planMonthly: 0 },
  claude: { planMonthly: 0 },
};

export const PROVIDERS = [
  { id: "claude", name: "Claude (Anthropic)", what: "Conversation" },
  { id: "elevenlabs", name: "ElevenLabs", what: "Voice clone, speech, transcription" },
  { id: "anam", name: "Anam", what: "Quick face" },
  { id: "tavus", name: "Tavus", what: "HD face" },
  { id: "simli", name: "Simli", what: "Legacy face" },
];

const DAY = 86400000;

export class Usage {
  // With a Postgres pool, events go to usage_events and rates to settings; otherwise files in DATA_DIR/usage.
  constructor(dataDir, pool = null) {
    this.pool = pool;
    this.dir = path.join(dataDir, "usage");
    if (!pool) fsSync.mkdirSync(this.dir, { recursive: true });
    this.ratesFile = path.join(this.dir, "rates.json");
    this.calls = new Map(); // meterId -> open call session
    this.writing = new Set(); // database inserts in flight
  }
  // Wait for recorded events to be saved (before reading them back, or before exiting).
  async flush() {
    while (this.writing.size) await Promise.allSettled([...this.writing]);
  }

  // ---------- Recording ----------
  record(provider, kind, units, ctx = {}, extra = {}) {
    if (!Number.isFinite(units) || units <= 0) return;
    const ev = { t: Date.now(), p: provider, k: kind, n: round(units, 4), ...owner(ctx), ...extra };
    if (this.pool) {
      const w = this.pool
        .query("insert into usage_events (t, provider, clone_id, owner_id, data) values ($1, $2, $3, $4, $5)", [ev.t, ev.p, ev.clone || null, ev.owner || null, JSON.stringify(ev)])
        .catch((err) => console.warn("usage record failed", err.message))
        .finally(() => this.writing.delete(w));
      this.writing.add(w);
      return;
    }
    const file = path.join(this.dir, `${monthKey(ev.t)}.jsonl`);
    try {
      fsSync.appendFileSync(file, JSON.stringify(ev) + "\n");
    } catch (err) {
      console.warn("usage record failed", err.message);
    }
  }

  // One Claude response. Fallback runs are priced by the model that actually served each part.
  claude(message, ctx, kind = "turn") {
    const u = message?.usage;
    if (!u) return;
    const parts = Array.isArray(u.iterations) && u.iterations.length ? u.iterations : [u];
    for (const part of parts) {
      const tokens = {
        in: part.input_tokens || 0,
        out: part.output_tokens || 0,
        cr: part.cache_read_input_tokens || 0,
        cw: part.cache_creation_input_tokens || 0,
      };
      const total = tokens.in + tokens.out + tokens.cr + tokens.cw;
      const model = part.model || message.model;
      const fast = (part.speed || u.speed) === "fast";
      this.record("claude", kind, total, ctx, { model: fast ? `${model} (fast)` : model, ...tokens });
    }
  }

  // Face time: a call session starts when the call page opens a face, and ends when it closes it,
  // or when its heartbeat stops (tab closed, network lost).
  startCall(kind, ctx) {
    const provider = { anam: "anam", tavus: "tavus", simli: "simli" }[kind];
    if (!provider) return null;
    const id = crypto.randomUUID();
    this.calls.set(id, { id, provider, ctx: owner(ctx), start: Date.now(), last: Date.now() });
    return id;
  }
  pingCall(id, cloneId) {
    const c = this.calls.get(id);
    if (c && c.ctx.clone === cloneId) c.last = Date.now();
  }
  endCall(id, cloneId, at = Date.now()) {
    const c = this.calls.get(id);
    if (!c || (cloneId && c.ctx.clone !== cloneId)) return;
    this.calls.delete(id);
    const minutes = Math.max(0, at - c.start) / 60000;
    this.record(c.provider, "minutes", minutes, c.ctx);
  }
  // Calls whose heartbeat stopped: bill up to the last heartbeat plus one interval.
  sweepCalls(idleMs = 3 * 60000) {
    const now = Date.now();
    for (const c of [...this.calls.values()]) if (now - c.last > idleMs) this.endCall(c.id, null, c.last + 60000);
  }
  endAllCalls() {
    for (const c of [...this.calls.values()]) this.endCall(c.id, null);
  }
  liveCalls() {
    return [...this.calls.values()].map((c) => ({ provider: c.provider, clone: c.ctx.clone, owner: c.ctx.owner, minutes: round((Date.now() - c.start) / 60000, 2) }));
  }

  // ---------- Rates ----------
  async rates() {
    let saved = {};
    try {
      saved = (this.pool ? await getSetting(this.pool, "rates") : JSON.parse(await fs.readFile(this.ratesFile, "utf8"))) || {};
    } catch {}
    const out = {};
    for (const [p, def] of Object.entries(DEFAULT_RATES)) out[p] = { ...def, ...pickNumbers(saved[p], def) };
    return out;
  }
  async setRates(input) {
    const current = await this.rates();
    for (const [p, def] of Object.entries(DEFAULT_RATES)) current[p] = { ...current[p], ...pickNumbers(input?.[p], def) };
    if (this.pool) await setSetting(this.pool, "rates", current);
    else await fs.writeFile(this.ratesFile, JSON.stringify(current, null, 2));
    return current;
  }

  // ---------- Reading ----------
  async events(sinceMs) {
    if (this.pool) {
      await this.flush();
      const r = await this.pool.query("select data from usage_events where t >= $1 order by t", [sinceMs]);
      return r.rows.map((x) => x.data);
    }
    const out = [];
    const months = new Set();
    for (let t = startOfMonth(sinceMs); t <= Date.now(); t = nextMonth(t)) months.add(monthKey(t));
    for (const m of months) {
      let text = "";
      try {
        text = await fs.readFile(path.join(this.dir, `${m}.jsonl`), "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.t >= sinceMs) out.push(ev);
        } catch {}
      }
    }
    return out;
  }

  // Totals per provider for today / last 7 days / this month, a 30-day daily series, and
  // breakdowns by AI version and by user (this month).
  async summary() {
    const rates = await this.rates();
    const now = Date.now();
    const today = startOfDay(now);
    const week = now - 7 * DAY;
    const month = startOfMonth(now);
    const seriesStart = today - 29 * DAY;
    const events = await this.events(Math.min(month, seriesStart));

    const providers = {};
    for (const p of PROVIDERS) providers[p.id] = { ...p, today: 0, week: 0, month: 0, units: {}, models: {} };
    const days = new Map();
    for (let d = seriesStart; d <= today; d += DAY) days.set(dayKey(d), { day: dayKey(d), total: 0, byProvider: {} });
    const byClone = new Map();
    const byOwner = new Map();

    for (const ev of events) {
      const cost = costOf(ev, rates);
      const p = providers[ev.p] || (providers[ev.p] = { id: ev.p, name: ev.p, today: 0, week: 0, month: 0, units: {}, models: {} });
      if (ev.t >= today) p.today += cost;
      if (ev.t >= week) p.week += cost;
      const day = days.get(dayKey(ev.t));
      if (day) {
        day.total += cost;
        day.byProvider[ev.p] = (day.byProvider[ev.p] || 0) + cost;
      }
      if (ev.t < month) continue;
      p.month += cost;
      const u = (p.units[ev.k] ||= { count: 0, units: 0, cost: 0 });
      u.count++;
      u.units += ev.n;
      u.cost += cost;
      if (ev.p === "claude") {
        const m = (p.models[ev.model || "unknown"] ||= { in: 0, out: 0, cr: 0, cw: 0, cost: 0, priced: Boolean(CLAUDE_PRICES[ev.model]) });
        m.in += ev.in || 0;
        m.out += ev.out || 0;
        m.cr += ev.cr || 0;
        m.cw += ev.cw || 0;
        m.cost += cost;
      }
      if (ev.clone) addTo(byClone, ev.clone, ev.p, cost, { owner: ev.owner || null });
      addTo(byOwner, ev.owner || "", ev.p, cost);
    }

    const planMonthly = Object.fromEntries(Object.entries(rates).map(([p, r]) => [p, r.planMonthly || 0]));
    const usageMonth = sum(Object.values(providers).map((p) => p.month));
    return {
      generatedAt: new Date(now).toISOString(),
      monthStart: new Date(month).toISOString(),
      rates,
      defaults: DEFAULT_RATES,
      providers: Object.values(providers).map((p) => ({ ...p, today: round(p.today, 4), week: round(p.week, 4), month: round(p.month, 4), plan: planMonthly[p.id] || 0 })),
      totals: {
        today: round(sum(Object.values(providers).map((p) => p.today)), 4),
        week: round(sum(Object.values(providers).map((p) => p.week)), 4),
        month: round(usageMonth, 4),
        plans: round(sum(Object.values(planMonthly)), 2),
      },
      days: [...days.values()],
      byClone: sortByTotal(byClone),
      byOwner: sortByTotal(byOwner),
      liveCalls: this.liveCalls(),
    };
  }
}

export function costOf(ev, rates) {
  switch (`${ev.p}:${ev.k}`) {
    case "elevenlabs:tts":
      return (ev.n / 1000) * rates.elevenlabs.ttsPer1kChars;
    case "elevenlabs:stt":
      return (ev.n / 3600) * rates.elevenlabs.sttPerHour;
    case "elevenlabs:voice":
      return ev.n * rates.elevenlabs.perVoiceClone;
    case "anam:minutes":
      return ev.n * rates.anam.perMinute;
    case "anam:avatar":
      return ev.n * rates.anam.perAvatar;
    case "tavus:minutes":
      return ev.n * rates.tavus.perMinute;
    case "tavus:face":
      return ev.n * rates.tavus.perFaceTraining;
    case "simli:minutes":
      return ev.n * rates.simli.perMinute;
  }
  if (ev.p === "claude") {
    const price = CLAUDE_PRICES[ev.model] || CLAUDE_PRICES[String(ev.model).replace(" (fast)", "")] || CLAUDE_PRICES["claude-opus-5-5"];
    return ((ev.in || 0) * price.in + (ev.out || 0) * price.out + (ev.cr || 0) * price.cr + (ev.cw || 0) * price.cw) / 1e6;
  }
  return 0;
}

// ---------- Live account status from each provider ----------
const liveCache = new Map();
async function cached(key, ms, fn) {
  const hit = liveCache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.value;
  const value = await fn().catch((err) => ({ error: err.message || String(err) }));
  liveCache.set(key, { at: Date.now(), value });
  return value;
}
export function clearLiveCache() {
  liveCache.clear();
}

// ElevenLabs: credits used and left this billing period (GET /v1/user/subscription).
export function elevenLabsAccount() {
  if (!process.env.ELEVENLABS_API_KEY) return Promise.resolve({ off: true });
  return cached("elevenlabs", 60000, async () => {
    const base = process.env.ELEVENLABS_BASE_URL || "https://api.elevenlabs.io";
    const res = await fetch(`${base}/v1/user/subscription`, { headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const perm = /missing the permission (\w+)/i.exec(body)?.[1];
      throw new Error(perm ? `The ElevenLabs key can't read the account (turn on the "${perm}" permission for the key to see credits here).` : `ElevenLabs answered ${res.status}.`);
    }
    const s = await res.json();
    return {
      plan: s.tier || null,
      status: s.status || null,
      used: s.character_count ?? null,
      limit: s.character_limit ?? null,
      resetsAt: s.next_character_count_reset_unix ? new Date(s.next_character_count_reset_unix * 1000).toISOString() : null,
      voiceSlots: s.voice_slots_used ?? s.voice_count ?? null,
      voiceLimit: s.voice_limit ?? null,
      openInvoices: Boolean(s.has_open_invoices),
      canExtend: s.can_extend_character_limit ?? null,
      nextInvoice: s.next_invoice ? { amountUsd: s.next_invoice.amount_due_cents != null ? s.next_invoice.amount_due_cents / 100 : null, at: s.next_invoice.next_payment_attempt_unix ? new Date(s.next_invoice.next_payment_attempt_unix * 1000).toISOString() : null } : null,
    };
  });
}

// Anam: minutes used this month, from its session list (GET /v1/sessions).
export function anamAccount() {
  if (!process.env.ANAM_API_KEY) return Promise.resolve({ off: true });
  return cached("anam", 120000, async () => {
    const base = process.env.ANAM_BASE_URL || "https://api.anam.ai";
    const from = new Date(startOfMonth(Date.now())).toISOString();
    let ms = 0;
    let sessions = 0;
    for (let page = 1; page <= 20; page++) {
      const url = `${base}/v1/sessions?page=${page}&perPage=100&from=${encodeURIComponent(from)}`;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.ANAM_API_KEY}` }, signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`Anam answered ${res.status}.`);
      const body = await res.json();
      const list = Array.isArray(body) ? body : body.data || body.sessions || [];
      for (const s of list) {
        sessions++;
        ms += Number(s.sessionLengthMs) || (s.startTime && s.endTime ? Date.parse(s.endTime) - Date.parse(s.startTime) : 0) || 0;
      }
      const last = body.meta?.lastPage ?? body.meta?.totalPages ?? body.lastPage;
      if (!list.length || list.length < 100 || (last && page >= last)) break;
    }
    return { minutesThisMonth: round(ms / 60000, 1), sessionsThisMonth: sessions };
  });
}

// Anthropic: actual billed cost this month, from the Usage and Cost Analytics API. Needs an Admin
// API key (ANTHROPIC_ADMIN_KEY); the normal API key can't read it. Data lags 4 to 24 hours.
export function anthropicAccount() {
  if (!process.env.ANTHROPIC_ADMIN_KEY) return Promise.resolve({ needsAdminKey: true });
  return cached("anthropic", 10 * 60000, async () => {
    const admin = new Anthropic({ apiKey: process.env.ANTHROPIC_ADMIN_KEY, baseURL: process.env.ANTHROPIC_ADMIN_BASE_URL || undefined });
    const startingAt = new Date(startOfMonth(Date.now())).toISOString();
    const byModel = {};
    let cents = 0;
    for await (const row of admin.beta.organization.analytics.cost.list({ starting_at: startingAt, group_by: ["model"], limit: 1000 })) {
      const c = Number(row.cost?.amount) || 0;
      cents += c;
      const m = row.group?.model || "other";
      byModel[m] = (byModel[m] || 0) + c / 100;
    }
    return { monthUsd: round(cents / 100, 2), byModel, note: "Billed cost for the whole Anthropic organization, so it includes any other apps on the same account." };
  });
}

// ---------- helpers ----------
function owner(ctx) {
  const out = {};
  if (ctx.clone) out.clone = ctx.clone;
  if (ctx.owner) out.owner = ctx.owner;
  return out;
}
function addTo(map, key, provider, cost, extra = {}) {
  const row = map.get(key) || { key, total: 0, byProvider: {}, ...extra };
  row.total += cost;
  row.byProvider[provider] = (row.byProvider[provider] || 0) + cost;
  map.set(key, row);
}
function sortByTotal(map) {
  return [...map.values()].sort((a, b) => b.total - a.total).map((r) => ({ ...r, total: round(r.total, 4) }));
}
function pickNumbers(input, def) {
  const out = {};
  if (!input || typeof input !== "object") return out;
  for (const k of Object.keys(def)) {
    const v = Number(input[k]);
    if (input[k] !== undefined && input[k] !== "" && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return out;
}
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;
const pad = (n) => String(n).padStart(2, "0");
function monthKey(t) {
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}
function dayKey(t) {
  return new Date(t).toISOString().slice(0, 10);
}
function startOfDay(t) {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
function startOfMonth(t) {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}
function nextMonth(t) {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}
