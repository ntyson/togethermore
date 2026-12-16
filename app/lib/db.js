// Where the demo keeps its data.
//
// With DATABASE_URL set (Railway: a Postgres service, referenced as ${{Postgres.DATABASE_URL}}),
// everything lives in Postgres: AI versions, profiles and Life Stories, photos, training videos,
// the spend log and settings. Without it (local development), the same data is kept as JSON files
// in DATA_DIR, as before.
//
// Records (AI versions, people) are JSON documents in a table per kind, with a few columns copied
// out of the document for querying. Callers only see plain objects either way.
import fs from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const SCHEMA = `
create table if not exists clones (
  id text primary key,
  owner_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  data jsonb not null
);
create index if not exists clones_owner on clones (owner_id);

create table if not exists people (
  id text primary key,
  owner_id text,
  kind text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  data jsonb not null
);
create index if not exists people_owner on people (owner_id);

create table if not exists photos (
  clone_id text primary key,
  mimetype text not null,
  data bytea not null
);

-- Training videos, in chunks so a few-hundred-MB file is never held in memory at once.
create table if not exists videos (
  name text primary key,
  mimetype text not null,
  size bigint not null,
  chunk_size integer not null,
  created_at timestamptz not null default now()
);
create table if not exists video_chunks (
  name text not null references videos (name) on delete cascade,
  seq integer not null,
  data bytea not null,
  primary key (name, seq)
);

-- The spend meter: one row per paid call (see lib/usage.js).
create table if not exists usage_events (
  id bigserial primary key,
  t bigint not null,
  provider text not null,
  clone_id text,
  owner_id text,
  data jsonb not null
);
create index if not exists usage_events_t on usage_events (t);

create table if not exists settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
`;

export async function connect(url) {
  const pool = new pg.Pool({
    connectionString: url,
    max: Number(process.env.PG_POOL_MAX) || 10,
    // Never wait forever: a dropped connection (e.g. the database restarted) must fail fast, not
    // leave every page loading. Dead idle connections are noticed by TCP keepalive and replaced.
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    query_timeout: 20_000,
    statement_timeout: 20_000,
    // Railway's private network (*.railway.internal) needs no TLS; its public proxy URL does.
    ssl: needsTls(url) ? { rejectUnauthorized: false } : undefined,
  });
  pool.on("error", (err) => console.warn("postgres idle client error", err.message));
  await pool.query(SCHEMA);
  return pool;
}

function needsTls(url) {
  if (/sslmode=disable/.test(url)) return false;
  if (/sslmode=/.test(url)) return true;
  try {
    const host = new URL(url).hostname;
    return !(host === "localhost" || host === "127.0.0.1" || host.endsWith(".railway.internal"));
  } catch {
    return false;
  }
}

// For /healthz: can we reach the database right now, and how fast?
export async function ping(pool) {
  const t0 = Date.now();
  try {
    await pool.query({ text: "select 1", query_timeout: 5000 });
    return { ok: true, ms: Date.now() - t0, connections: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
  } catch (err) {
    return { ok: false, error: err.message, connections: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
  }
}

export async function withTx(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const out = await fn(client);
    await client.query("commit");
    return out;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Per-id queue, so two changes to the same record in this process run one after the other.
class Locks {
  constructor() {
    this.map = new Map();
  }
  async run(id, fn) {
    const prev = this.map.get(id) || Promise.resolve();
    let release;
    const mine = new Promise((r) => (release = r));
    const tail = prev.then(() => mine);
    this.map.set(id, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.map.get(id) === tail) this.map.delete(id);
    }
  }
}

const ID_RE = /^[0-9a-f-]{36}$/;

// ---------- JSON documents: one file per record ----------
export class FileDocs {
  constructor(dir) {
    this.dir = dir;
    this.locks = new Locks();
  }
  async init() {
    await fs.mkdir(this.dir, { recursive: true });
  }
  file(id) {
    return ID_RE.test(id || "") ? path.join(this.dir, `${id}.json`) : null;
  }
  async get(id) {
    const f = this.file(id);
    if (!f) return null;
    try {
      return JSON.parse(await fs.readFile(f, "utf8"));
    } catch {
      return null;
    }
  }
  async list() {
    const out = [];
    for (const n of await fs.readdir(this.dir)) {
      if (!n.endsWith(".json")) continue;
      const d = await this.get(n.slice(0, -5));
      if (d) out.push(d);
    }
    return out;
  }
  async write(doc) {
    const f = this.file(doc.id);
    if (!f) throw new Error("bad id");
    await fs.writeFile(`${f}.tmp`, JSON.stringify(doc, null, 2));
    await fs.rename(`${f}.tmp`, f);
  }
  async remove(id) {
    const f = this.file(id);
    if (f) await fs.rm(f, { force: true });
  }
  // Read-modify-write: fn may change the record; returns it saved, or null if it doesn't exist.
  patch(id, fn) {
    return this.locks.run(id, async () => {
      const doc = await this.get(id);
      if (!doc) return null;
      await fn(doc);
      await this.write(doc);
      return doc;
    });
  }
}

// ---------- JSON documents: a Postgres table ----------
export class PgDocs {
  constructor(pool, table) {
    this.pool = pool;
    this.table = table; // "clones" or "people" (fixed names, never user input)
    this.locks = new Locks();
  }
  async init() {}
  async get(id) {
    if (!ID_RE.test(id || "")) return null;
    const r = await this.pool.query(`select data from ${this.table} where id = $1`, [id]);
    return r.rows[0]?.data || null;
  }
  async list() {
    const r = await this.pool.query(`select data from ${this.table}`);
    return r.rows.map((x) => x.data);
  }
  async write(doc, db = this.pool) {
    if (!ID_RE.test(doc.id || "")) throw new Error("bad id");
    const cols = { id: doc.id, owner_id: doc.ownerId || null, created_at: doc.createdAt || new Date().toISOString() };
    if (this.table === "people") cols.kind = doc.kind || null;
    const names = Object.keys(cols);
    const values = Object.values(cols);
    await db.query(
      `insert into ${this.table} (${names.join(", ")}, data, updated_at)
       values (${names.map((_, i) => `$${i + 1}`).join(", ")}, $${names.length + 1}, now())
       on conflict (id) do update set ${names.slice(1).map((n) => `${n} = excluded.${n}`).join(", ")}, data = excluded.data, updated_at = now()`,
      [...values, JSON.stringify(doc)],
    );
  }
  async remove(id) {
    await this.pool.query(`delete from ${this.table} where id = $1`, [id]);
  }
  // The row is locked for the change, so other servers can't overwrite it in between either.
  patch(id, fn) {
    if (!ID_RE.test(id || "")) return Promise.resolve(null);
    return this.locks.run(id, () =>
      withTx(this.pool, async (client) => {
        const r = await client.query(`select data from ${this.table} where id = $1 for update`, [id]);
        const doc = r.rows[0]?.data;
        if (!doc) return null;
        await fn(doc);
        await this.write(doc, client);
        return doc;
      }),
    );
  }
}

// ---------- Small settings (e.g. spend rates) ----------
export async function getSetting(pool, key) {
  const r = await pool.query("select value from settings where key = $1", [key]);
  return r.rows[0]?.value ?? null;
}
export async function setSetting(pool, key, value, db = pool) {
  await db.query(
    "insert into settings (key, value, updated_at) values ($1, $2, now()) on conflict (key) do update set value = excluded.value, updated_at = now()",
    [key, JSON.stringify(value)],
  );
}
