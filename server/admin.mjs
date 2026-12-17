// /api/admin/*: the site's admin (requireAdmin is applied by the router in start.mjs).
import { pool, query } from "./db.mjs";
import { getSettings, validate, saveSettings, describe, DEFAULTS } from "./settings.mjs";
import { billingStatus, retryPayment, cancelMembership, findPlan, LIVE } from "./billing.mjs";
import { configured, mode, EpdError } from "./epd.mjs";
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
      (SELECT count(*)::int FROM beta_members WHERE status = ANY($1::text[])) AS members,
      (SELECT count(*)::int FROM beta_members WHERE status = 'past_due') AS payment_problems,
      (SELECT count(*)::int FROM beta_members WHERE status = ANY($1::text[]) AND access_at IS NULL) AS no_access,
      (SELECT count(*)::int FROM beta_members WHERE status = 'pending' AND created_at > now() - interval '1 day') AS checkouts_open,
      (SELECT COALESCE(sum(CASE WHEN lock_months = 0 OR lock_ends_at > now() THEN locked_cents ELSE regular_cents END), 0)::bigint
         FROM beta_members WHERE status = ANY($1::text[]) AND NOT cancel_at_period_end) AS mrr_cents`,
    [LIVE],
  );
  res.json({ database: true, ...rows[0], mrr_cents: Number(rows[0].mrr_cents) });
}

/** GET /api/admin/epd: is EPD set up for today's prices (a monthly plan at the price new members will be billed)? */
export async function epdCheck(_req, res) {
  if (!configured()) return res.json({ configured: false });
  const s = await getSettings();
  const cents = s.lockMonths === 0 ? s.lockedPriceCents : s.regularPriceCents;
  try {
    const plan = await findPlan(cents, { fresh: true });
    res.json({ configured: true, mode: mode(), planCents: cents, plan: plan ? { id: plan.id, name: plan.name } : null });
  } catch (err) {
    res.json({ configured: true, mode: mode(), planCents: cents, error: epdMessage(err) });
  }
}

/**
 * POST /api/admin/members/:id/start: retry a member's failed payment, or start monthly billing that's due but didn't
 * start by itself (e.g. there was no matching plan in EPD). 402 if the card was declined again.
 */
export async function start(req, res) {
  if (!/^\d{1,18}$/.test(req.params.id)) return res.status(404).json({ error: "There's no such member." });
  const m = await memberAction(res, () => retryPayment(req.params.id));
  if (!m) return;
  console.log(`admin: member #${m.id}'s payment retried by ${req.user.local ? "local admin" : "an admin"}: ${m.status}`);
  const row = Object.fromEntries(MEMBER_COLS.map((c) => [c, m[c]]));
  if (m.status === "past_due") return res.status(402).json({ error: `Declined: ${m.last_payment_error || "the card was declined"}.`, member: row });
  res.json({ member: row });
}

/** POST /api/admin/members/:id/cancel: end a membership now. EPD stops billing them. (Refunds are made in EPD's portal.) */
export async function cancel(req, res) {
  if (!/^\d{1,18}$/.test(req.params.id)) return res.status(404).json({ error: "There's no such member." });
  const m = await memberAction(res, () => cancelMembership(req.params.id, { immediately: true }));
  if (!m) return;
  console.log(`admin: member #${m.id}'s membership canceled by ${req.user.local ? "local admin" : "an admin"}`);
  res.json({ member: Object.fromEntries(MEMBER_COLS.map((c) => [c, m[c]])) });
}

async function memberAction(res, fn) {
  if (!pool) {
    res.status(503).json({ error: "There's no database. Set DATABASE_URL." });
    return null;
  }
  try {
    return await fn();
  } catch (err) {
    if (err.expose) {
      res.status(err.status).json({ error: err.message });
      return null;
    }
    if (err instanceof EpdError) {
      res.status(502).json({ error: epdMessage(err) });
      return null;
    }
    throw err;
  }
}

const epdMessage = (err) => (err instanceof EpdError ? `EPD said: ${err.message}${err.requestId ? ` (request ${err.requestId})` : ""}` : err.message);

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
const MEMBER_COLS = ["id", "created_at", "paid_at", "activated_at", "first_bill_at", "access_at", "name", "email", "phone", "status",
  "cancel_at_period_end", "current_period_end", "canceled_at", "first_month_cents", "locked_cents", "regular_cents", "lock_months", "free_months",
  "lock_ends_at", "card_brand", "card_last4", "last_payment_error", "bill_attempts", "next_attempt_at", "user_id", "epd_customer_id",
  "epd_order_id", "epd_subscription_id"];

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
