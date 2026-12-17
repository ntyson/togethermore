// Call logs: a timeline of everything that happens on each call, for diagnosing problems.
//
// The call page records what happens in the browser (microphone, voice detection, the face SDK, each
// turn's progress, errors) and sends it in batches. The server adds its own side of each turn
// (transcription, Claude, the voice, Tavus) under the same call id. Admins read them at /admin → Calls.
//
// Logs hold what was said (transcripts and replies), never audio. They are deleted after KEEP_DAYS.
import fs from "node:fs/promises";
import path from "node:path";

export const KEEP_DAYS = 30;
const ID_RE = /^[0-9a-f-]{36}$/;
const MAX_EVENTS = 5000; // per call
const MAX_EVENT_BYTES = 4000;

const SCHEMA = `
create table if not exists calls (
  id text primary key,
  clone_id text not null,
  owner_id text,
  loved_one_id text,
  started_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  info jsonb not null default '{}',
  event_count integer not null default 0,
  turns integer not null default 0,
  problems integer not null default 0
);
create index if not exists calls_started on calls (started_at desc);
create index if not exists calls_clone on calls (clone_id);
create table if not exists call_events (
  id bigserial primary key,
  call_id text not null references calls (id) on delete cascade,
  t bigint not null,
  src text not null,
  type text not null,
  data jsonb not null default '{}'
);
create index if not exists call_events_call on call_events (call_id, t);
`;

// Event types that count as a turn, and as a problem, in the call list.
const TURN_TYPES = new Set(["turn.done"]);
const PROBLEM_TYPES = new Set(["turn.error", "turn.timeout", "turn.empty", "face.failed", "face.closed", "mic.failed", "page.error", "turn.stalled", "session.warning"]);

function clean(ev, src) {
  const { t, type, ...data } = ev || {};
  if (typeof type !== "string" || !type) return null;
  let json = JSON.stringify(data);
  if (json.length > MAX_EVENT_BYTES) json = JSON.stringify({ truncated: json.slice(0, MAX_EVENT_BYTES) });
  const time = Number(t);
  return { t: Number.isFinite(time) && Math.abs(time - Date.now()) < 864e5 ? Math.round(time) : Date.now(), src, type: type.slice(0, 60), data: JSON.parse(json) };
}

export class CallLogs {
  constructor(dataDir, pool = null) {
    this.pool = pool;
    this.dir = path.join(dataDir, "calls");
    this.known = new Map(); // call id -> clone id, for calls seen since start
    this.described = new Set(); // calls whose browser details (who's calling, which browser) are saved
  }
  async init() {
    if (this.pool) await this.pool.query(SCHEMA);
    else await fs.mkdir(this.dir, { recursive: true });
  }

  // Makes sure the call exists and belongs to this AI version. Returns false if the id is taken by another.
  async ensure(callId, clone, meta = {}) {
    if (!ID_RE.test(callId || "") || !clone) return false;
    const seen = this.known.get(callId);
    if (seen) {
      if (seen === clone.id) await this.describe(callId, meta);
      return seen === clone.id;
    }
    const info = { face: null, userAgent: String(meta.userAgent || "").slice(0, 300) || null, cloneName: clone.name, lovedOne: meta.lovedOneLabel || null };
    if (this.pool) {
      await this.pool.query(
        "insert into calls (id, clone_id, owner_id, loved_one_id, info) values ($1, $2, $3, $4, $5) on conflict (id) do nothing",
        [callId, clone.id, clone.ownerId || null, meta.lovedOneId || null, JSON.stringify(info)],
      );
      const r = await this.pool.query("select clone_id from calls where id = $1", [callId]);
      if (r.rows[0]?.clone_id !== clone.id) return false;
    } else {
      const file = path.join(this.dir, `${callId}.json`);
      const existing = await fs.readFile(file, "utf8").then(JSON.parse, () => null);
      if (existing && existing.cloneId !== clone.id) return false;
      if (!existing)
        await fs.writeFile(file, JSON.stringify({ id: callId, cloneId: clone.id, ownerId: clone.ownerId || null, lovedOneId: meta.lovedOneId || null, startedAt: new Date().toISOString(), info }));
    }
    this.known.set(callId, clone.id);
    await this.describe(callId, meta);
    return true;
  }

  // The browser's details arrive with its first batch, which may come after the server's first event.
  async describe(callId, meta) {
    if (!meta?.userAgent || this.described.has(callId)) return;
    this.described.add(callId);
    const add = { userAgent: String(meta.userAgent).slice(0, 300), lovedOne: meta.lovedOneLabel || null };
    if (this.pool) {
      await this.pool.query("update calls set info = info || $2::jsonb, loved_one_id = coalesce(loved_one_id, $3) where id = $1", [callId, JSON.stringify(add), meta.lovedOneId || null]);
    } else {
      const file = path.join(this.dir, `${callId}.json`);
      const c = await fs.readFile(file, "utf8").then(JSON.parse, () => null);
      if (c) await fs.writeFile(file, JSON.stringify({ ...c, lovedOneId: c.lovedOneId || meta.lovedOneId || null, info: { ...c.info, ...add } }));
    }
  }

  async add(callId, events, src) {
    const rows = (Array.isArray(events) ? events : [events]).map((e) => clean(e, src)).filter(Boolean);
    if (!rows.length) return;
    const turns = rows.filter((r) => TURN_TYPES.has(r.type)).length;
    const problems = rows.filter((r) => PROBLEM_TYPES.has(r.type)).length;
    // The face actually used (known only once it's on screen; it can change mid-call).
    const faces = [...new Set(rows.filter((r) => r.type === "face.started" && r.data.kind).map((r) => r.data.kind))];
    if (faces.length) await this.noteFaces(callId, faces);
    // How long the call really lasted (later events, like filing it into the Life Stories, don't count).
    const end = rows.find((r) => r.type === "call.end" && Number.isFinite(Number(r.data.seconds)));
    if (end) await this.setInfo(callId, { seconds: Math.round(Number(end.data.seconds)) });
    if (this.pool) {
      const r = await this.pool.query(
        "update calls set event_count = event_count + $2, turns = turns + $3, problems = problems + $4, last_at = now() where id = $1 and event_count < $5 returning id",
        [callId, rows.length, turns, problems, MAX_EVENTS],
      );
      if (!r.rowCount) return;
      const params = [];
      const values = rows.map((row, i) => {
        params.push(callId, row.t, row.src, row.type, JSON.stringify(row.data));
        return `($${i * 5 + 1}, $${i * 5 + 2}, $${i * 5 + 3}, $${i * 5 + 4}, $${i * 5 + 5})`;
      });
      await this.pool.query(`insert into call_events (call_id, t, src, type, data) values ${values.join(", ")}`, params);
    } else {
      await fs.appendFile(path.join(this.dir, `${callId}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    }
  }

  async noteFaces(callId, kinds) {
    const merge = (info) => {
      const list = String(info.face || "").split(" → ").filter(Boolean);
      for (const k of kinds) if (list.at(-1) !== k) list.push(k);
      return { ...info, face: list.join(" → ") };
    };
    if (this.pool) {
      const r = await this.pool.query("select info from calls where id = $1", [callId]);
      if (r.rows[0]) await this.pool.query("update calls set info = $2 where id = $1", [callId, JSON.stringify(merge(r.rows[0].info))]);
    } else {
      const file = path.join(this.dir, `${callId}.json`);
      const c = await fs.readFile(file, "utf8").then(JSON.parse, () => null);
      if (c) await fs.writeFile(file, JSON.stringify({ ...c, info: merge(c.info || {}) }));
    }
  }

  // Server-side events: fire and forget, never break a call.
  server(callId, clone, type, data = {}) {
    if (!callId) return;
    this.ensure(callId, clone)
      .then((ok) => ok && this.add(callId, { t: Date.now(), type, ...data }, "server"))
      .catch((err) => console.warn("call log failed", err.message));
  }

  // ownerId: a user's calls (the AI version owner's); cloneIds: calls to any of these AI versions.
  async list({ cloneId = null, callId = null, ownerId = null, cloneIds = null, limit = 100 } = {}) {
    if (this.pool) {
      const [where, arg] = callId
        ? ["where id = $2", callId]
        : cloneId
          ? ["where clone_id = $2", cloneId]
          : ownerId
            ? ["where owner_id = $2", ownerId]
            : cloneIds
              ? ["where clone_id = any($2)", cloneIds]
              : ["", null];
      const r = await this.pool.query(
        `select id, clone_id, owner_id, loved_one_id, started_at, last_at, info, event_count, turns, problems from calls ${where} order by started_at desc limit $1`,
        arg ? [limit, arg] : [limit],
      );
      return r.rows.map((c) => ({
        id: c.id, cloneId: c.clone_id, ownerId: c.owner_id, lovedOneId: c.loved_one_id, startedAt: c.started_at.toISOString(), lastAt: c.last_at.toISOString(),
        info: c.info, events: c.event_count, turns: c.turns, problems: c.problems,
      }));
    }
    const out = [];
    for (const n of await fs.readdir(this.dir).catch(() => [])) {
      if (!n.endsWith(".json") || (callId && n !== `${callId}.json`)) continue;
      const c = await fs.readFile(path.join(this.dir, n), "utf8").then(JSON.parse, () => null);
      if (!c || (cloneId && c.cloneId !== cloneId) || (ownerId && c.ownerId !== ownerId) || (cloneIds && !cloneIds.includes(c.cloneId))) continue;
      const events = await this.events(c.id);
      out.push({
        ...c, lastAt: events.length ? new Date(events.at(-1).t).toISOString() : c.startedAt, events: events.length,
        turns: events.filter((e) => TURN_TYPES.has(e.type)).length, problems: events.filter((e) => PROBLEM_TYPES.has(e.type)).length,
      });
    }
    return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit);
  }

  async get(callId) {
    if (!ID_RE.test(callId || "")) return null;
    const [call] = await this.list({ callId, limit: 1 });
    return call ? { ...call, timeline: await this.events(callId) } : null;
  }

  async events(callId) {
    if (this.pool) {
      const r = await this.pool.query("select t, src, type, data from call_events where call_id = $1 order by t, id", [callId]);
      return r.rows.map((e) => ({ t: Number(e.t), src: e.src, type: e.type, ...e.data }));
    }
    const text = await fs.readFile(path.join(this.dir, `${callId}.jsonl`), "utf8").catch(() => "");
    return text
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const e = JSON.parse(l);
        return { t: e.t, src: e.src, type: e.type, ...e.data };
      })
      .sort((a, b) => a.t - b.t);
  }

  // What was said on the call, from the server's own records: each finished turn's words as
  // speech-to-text heard them, and the reply. Turns that were cancelled or failed are left out.
  async transcript(callId) {
    const turns = new Map();
    for (const e of await this.events(callId)) {
      if (e.src !== "server" || !e.turn) continue;
      const t = turns.get(e.turn) || {};
      if (e.type === "turn.heard") t.heard = e.text;
      else if (e.type === "turn.reply") t.reply = e.text;
      else if (e.type === "turn.done") t.done = true;
      turns.set(e.turn, t);
    }
    const out = [];
    for (const t of turns.values()) {
      if (!t.done) continue;
      if (t.heard) out.push({ role: "user", content: t.heard });
      if (t.reply) out.push({ role: "assistant", content: t.reply });
    }
    return out;
  }

  // Merges fields into a call's info (e.g. how many turns have been filed into Life Stories).
  async setInfo(callId, add) {
    if (this.pool) {
      await this.pool.query("update calls set info = info || $2::jsonb where id = $1", [callId, JSON.stringify(add)]);
      return;
    }
    const file = path.join(this.dir, `${callId}.json`);
    const c = await fs.readFile(file, "utf8").then(JSON.parse, () => null);
    if (c) await fs.writeFile(file, JSON.stringify({ ...c, info: { ...c.info, ...add } }));
  }

  async sweep() {
    const cutoff = Date.now() - KEEP_DAYS * 864e5;
    if (this.pool) {
      await this.pool.query("delete from calls where started_at < $1", [new Date(cutoff)]);
      return;
    }
    for (const n of await fs.readdir(this.dir).catch(() => [])) {
      const st = await fs.stat(path.join(this.dir, n)).catch(() => null);
      if (st && st.mtimeMs < cutoff) await fs.rm(path.join(this.dir, n), { force: true });
    }
  }
}
