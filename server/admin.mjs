// /api/admin/*: the site's admin (requireAdmin is applied by the router in start.mjs).
import { pool, query } from "./db.mjs";
import { getSettings, validate, saveSettings, describe, DEFAULTS } from "./settings.mjs";
import { billingStatus, startMembership, BILLING, LIVE } from "./billing.mjs";
import { AUTH_MODE } from "./auth.mjs";

export async function me(req, res) {
  res.json({ user: { name: req.user.name, email: req.user.email, local: Boolean(req.user.local) }, mode: AUTH_MODE });
}

export async function readSettings(_req, res) {
  const settings = await getSettings();
  res.json({ settings, defaults: DEFAULTS, terms: describe(settings), status: billingStatus() });
}

export async function writeSettings(req, res) {
  const current = await getSettings();
  const { values, errors } = validate(req.body, current);
  if (errors) return res.status(400).json({ error: "Please fix the highlighted settings.", fields: errors });
  const settings = await saveSettings(values, req.user.email || req.user.name);
  console.log(`admin: settings changed by ${req.user.local ? "local admin" : "an admin"}: ${Object.keys(values).join(", ")}`);
  res.json({ settings, terms: describe(settings) });
}

export async function summary(_req, res) {
  if (!pool) return res.json({ database: false });
  const { rows } = await query(
    `SELECT
      (SELECT count(*)::int FROM waitlist) AS waitlist,
      (SELECT count(*)::int FROM waitlist WHERE created_at > now() - interval '7 days') AS waitlist_7d,
      (SELECT count(*)::int FROM beta_members WHERE status = ANY($2::text[])) AS members,
      (SELECT count(*)::int FROM beta_members WHERE status IN ('awaiting_activation', 'activating')) AS not_started,
      (SELECT count(*)::int FROM beta_members WHERE status = ANY($2::text[]) AND access_at IS NULL) AS no_access,
      (SELECT count(*)::int FROM beta_members WHERE status = 'pending' AND created_at > now() - interval '1 day') AS checkouts_open,
      (SELECT COALESCE(sum(CASE WHEN lock_ends_at IS NULL OR lock_ends_at > now() THEN locked_cents ELSE regular_cents END), 0)::bigint
         FROM beta_members WHERE status = ANY($1::text[])) AS mrr_cents`,
    [BILLING, LIVE],
  );
  res.json({ database: true, ...rows[0], mrr_cents: Number(rows[0].mrr_cents) });
}

/** POST /api/admin/members/:id/start: start a paid member's subscription, if it didn't start by itself after paying. */
export async function start(req, res) {
  if (!/^\d{1,18}$/.test(req.params.id)) return res.status(404).json({ error: "There's no such member." });
  try {
    const m = await startMembership(req.params.id);
    console.log(`admin: member #${m.id}'s subscription started by ${req.user.local ? "local admin" : "an admin"}`);
    res.json({ member: Object.fromEntries(MEMBER_COLS.map((c) => [c, m[c]])) });
  } catch (err) {
    if (err.status) throw err;
    if (err.type && String(err.type).startsWith("Stripe")) return res.status(502).json({ error: `Stripe said: ${err.message}` });
    throw err;
  }
}

/** POST /api/admin/members/:id/access: record that a founding member has been given beta access. */
export async function giveAccess(req, res) {
  if (!pool) return res.status(503).json({ error: "There's no database. Set DATABASE_URL." });
  if (!/^\d{1,18}$/.test(req.params.id)) return res.status(404).json({ error: "There's no such member." });
  const { rows } = await query(
    `UPDATE beta_members SET access_at = COALESCE(access_at, now()), updated_at = now()
     WHERE id = $1 AND status = ANY($2::text[]) RETURNING ${MEMBER_COLS.join(", ")}`,
    [req.params.id, LIVE],
  );
  if (!rows[0]) return res.status(409).json({ error: "Only current members can be given access." });
  console.log(`admin: member #${rows[0].id} given beta access by ${req.user.local ? "local admin" : "an admin"}`);
  res.json({ member: rows[0] });
}

const WAITLIST_COLS = ["id", "created_at", "name", "email", "care_name", "care_age", "help", "status", "source", "utm_source", "utm_medium", "utm_campaign", "referrer", "landing_page", "submissions"];
const MEMBER_COLS = ["id", "created_at", "paid_at", "activated_at", "first_bill_at", "access_at", "name", "email", "status", "cancel_at_period_end", "current_period_end", "first_month_cents", "locked_cents", "regular_cents", "lock_months", "free_months", "lock_ends_at", "user_id", "stripe_customer_id", "stripe_subscription_id"];

export const waitlist = listing("waitlist", WAITLIST_COLS, "");
export const members = listing("beta_members", MEMBER_COLS, "WHERE status <> 'pending'");

function listing(table, cols, where) {
  return async (req, res) => {
    if (!pool) return res.status(503).json({ error: "There's no database. Set DATABASE_URL." });
    const csv = req.query.format === "csv";
    const limit = csv ? 100000 : Math.min(Number(req.query.limit) || 200, 1000);
    const { rows } = await query(`SELECT ${cols.join(", ")} FROM ${table} ${where} ORDER BY created_at DESC LIMIT $1`, [limit]);
    if (!csv) return res.json({ rows });
    const day = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="togethermore-${table.replace("_", "-")}-${day}.csv"`);
    res.send([cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n"));
  };
}

function csvCell(v) {
  if (v === null || v === undefined) return "";
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheets running a cell as a formula
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
