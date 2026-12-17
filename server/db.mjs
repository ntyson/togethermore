// The site's database: the same Railway Postgres as the demo app (DATABASE_URL = ${{Postgres.DATABASE_URL}}),
// so a Clerk user's waitlist signup, beta membership and AI versions all live side by side.
//
// Tables this site owns: waitlist, beta_members. Shared with the demo: settings (the site uses key 'site').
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
-- 'waitlist' until they pay the first beta month, then 'beta'.
ALTER TABLE waitlist ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'waitlist';

-- One row per beta checkout. The price columns keep the terms the member agreed to when they paid.
CREATE TABLE IF NOT EXISTS beta_members (
  id                      BIGSERIAL PRIMARY KEY,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  email                   TEXT,
  email_key               TEXT,
  name                    TEXT,
  user_id                 TEXT,            -- Clerk user id (the same Clerk app as the demo)
  waitlist_id             BIGINT,
  checkout_session_id     TEXT NOT NULL UNIQUE,
  stripe_customer_id      TEXT,
  stripe_subscription_id  TEXT UNIQUE,
  status                  TEXT NOT NULL DEFAULT 'pending',  -- pending, awaiting_activation, then Stripe's subscription status
  cancel_at_period_end    BOOLEAN NOT NULL DEFAULT false,
  current_period_end      TIMESTAMPTZ,
  canceled_at             TIMESTAMPTZ,
  paid_at                 TIMESTAMPTZ,
  first_month_cents       INTEGER NOT NULL,
  locked_cents            INTEGER NOT NULL,
  regular_cents           INTEGER NOT NULL,
  lock_months             INTEGER NOT NULL,  -- 0 = locked for as long as they stay a member
  lock_ends_at            TIMESTAMPTZ
);
-- The first month is a one-time payment; the subscription starts when an admin activates the member.
ALTER TABLE beta_members ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ;  -- when their subscription started
-- Founding members: free months after the paid first month, the first payment after them, and when beta access was given.
ALTER TABLE beta_members ADD COLUMN IF NOT EXISTS free_months INTEGER NOT NULL DEFAULT 0;
ALTER TABLE beta_members ADD COLUMN IF NOT EXISTS first_bill_at TIMESTAMPTZ;
ALTER TABLE beta_members ADD COLUMN IF NOT EXISTS access_at TIMESTAMPTZ;
ALTER TABLE beta_members ADD COLUMN IF NOT EXISTS stripe_payment_intent_id TEXT;
ALTER TABLE beta_members ADD COLUMN IF NOT EXISTS stripe_payment_method_id TEXT;
CREATE INDEX IF NOT EXISTS beta_members_user ON beta_members (user_id);
CREATE INDEX IF NOT EXISTS beta_members_email ON beta_members (email_key);

-- Same definition as the demo's settings table.
CREATE TABLE IF NOT EXISTS settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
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
