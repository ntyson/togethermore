// The site's database: the same Railway Postgres as the demo app (DATABASE_URL = ${{Postgres.DATABASE_URL}}).
// The site writes only the `waitlist`, `chats` and `chat_messages` tables. (A `questions` table may exist from the
// short-lived "Request more info" form of Dec 19, 2026; nothing uses it now.) (Tables from the old paid beta, `beta_members` and the `settings` row
// 'site', are left as they were: the site no longer reads or writes them.)
import pg from "pg";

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
);

CREATE TABLE IF NOT EXISTS chats (
  id            BIGSERIAL PRIMARY KEY,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  token_hash    TEXT NOT NULL,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL,
  topic         TEXT NOT NULL,
  mode          TEXT NOT NULL DEFAULT 'ai',
  needs_human   BOOLEAN NOT NULL DEFAULT false,
  admin_seen_id BIGINT NOT NULL DEFAULT 0,
  source        TEXT,
  utm_source    TEXT,
  utm_medium    TEXT,
  utm_campaign  TEXT,
  utm_term      TEXT,
  utm_content   TEXT,
  referrer      TEXT,
  landing_page  TEXT
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id            BIGSERIAL PRIMARY KEY,
  chat_id       BIGINT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  role          TEXT NOT NULL,
  body          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_messages_chat_id ON chat_messages (chat_id, id);
`;

export const pool = process.env.DATABASE_URL
  ? new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      max: Number(process.env.PG_POOL_MAX) || 5,
      connectionTimeoutMillis: 5000,
      // Railway's private network (*.railway.internal) needs no TLS; its public proxy URL does.
      ssl: needsTls(process.env.DATABASE_URL) ? { rejectUnauthorized: false } : undefined,
    })
  : null;
pool?.on("error", (err) => console.error("db: idle connection failed:", err.message));

let schemaReady = null;
/** Resolves once the tables exist. Retries on the next call if it failed (e.g. the database was still starting). */
export function ready() {
  if (!pool) return Promise.reject(new Error("DATABASE_URL is not set"));
  schemaReady ??= pool.query(SCHEMA).catch((err) => {
    schemaReady = null;
    throw err;
  });
  return schemaReady;
}

/** pool.query, after the schema is in place. */
export async function query(text, params) {
  await ready();
  return pool.query(text, params);
}

export async function close() {
  await pool?.end().catch(() => {});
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
