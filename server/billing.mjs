// The paid beta, through Stripe.
//
// Paying the first month makes someone a beta member and locks in their price. The subscription Stripe creates:
//   - the first invoice is the beta price (settings.betaPriceCents), charged at checkout;
//   - then the locked price every month, for settings.lockMonths months in all (0 = for as long as they stay);
//   - then the regular price.
// That's done with a monthly price at the regular amount plus a repeating coupon worth (regular - locked) for
// lockMonths months, and a one-off line for (beta - locked) when the first month costs more. Stripe keeps each
// member's terms from the day they paid, so changing prices in /admin only affects new members.
//
// Variables: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET (webhook endpoint: POST /api/stripe/webhook).
// For tests only: STRIPE_API_BASE points the SDK at a fake Stripe (e.g. http://localhost:4400).
import Stripe from "stripe";
import { pool, query } from "./db.mjs";
import { getSettings, describe } from "./settings.mjs";

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY, apiBase()) : null;
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || "";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LIVE = ["active", "trialing", "past_due"]; // statuses that count as a current member

export const billingStatus = () => ({ stripe: Boolean(stripe), webhook: Boolean(WEBHOOK_SECRET), database: Boolean(pool) });
export const checkoutReady = () => Boolean(stripe && pool);

/** POST /api/beta/checkout { email, name, waitlistId?, source? } → { url } of a Stripe Checkout page. */
export async function createCheckout(req, res) {
  if (!checkoutReady()) return res.status(503).json({ error: "Beta sign-up isn't open yet. You're on the waitlist, and we'll email you." });
  const s = await getSettings();
  if (!s.betaOpen) return res.status(409).json({ error: "The beta is full right now. You're on the waitlist, and we'll email you." });

  const body = req.body || {};
  const email = String(body.email || "").trim().slice(0, 254) || req.user?.email || "";
  const name = String(body.name || "").trim().slice(0, 200) || req.user?.name || "";
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Please enter a valid email address.", fields: { email: "Please enter a valid email address." } });
  const waitlistId = /^\d{1,18}$/.test(String(body.waitlistId || "")) ? String(body.waitlistId) : null;
  const userId = req.user && !req.user.local ? req.user.id : null;

  const { rows: existing } = await query(
    `SELECT status, stripe_customer_id FROM beta_members WHERE email_key = $1 AND stripe_customer_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
    [email.toLowerCase()],
  );
  if (existing[0] && LIVE.includes(existing[0].status)) {
    return res.status(409).json({ error: "You're already a beta member with this email. Sign in to manage your membership.", member: true });
  }

  const terms = describe(s);
  const lineItems = [
    {
      price_data: {
        currency: "usd",
        unit_amount: s.lockMonths > 0 ? s.regularPriceCents : s.lockedPriceCents,
        recurring: { interval: "month" },
        product_data: { name: "TogetherMore beta membership" },
      },
      quantity: 1,
    },
  ];
  const extra = s.betaPriceCents - s.lockedPriceCents;
  if (extra > 0) {
    lineItems.push({ price_data: { currency: "usd", unit_amount: extra, product_data: { name: "Beta sign-up, first month" } }, quantity: 1 });
  }
  const off = s.lockMonths > 0 ? s.regularPriceCents - s.lockedPriceCents : 0;
  const terms_meta = {
    first_month_cents: String(s.betaPriceCents),
    locked_cents: String(s.lockedPriceCents),
    regular_cents: String(s.regularPriceCents),
    lock_months: String(s.lockMonths),
  };
  const metadata = { source: "togethermore-beta", name, waitlist_id: waitlistId || "", user_id: userId || "", ...terms_meta };
  const origin = siteOrigin(req);

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    line_items: lineItems,
    ...(off > 0 ? { discounts: [{ coupon: await lockCoupon(off, s.lockMonths) }] } : {}),
    ...(existing[0]?.stripe_customer_id ? { customer: existing[0].stripe_customer_id } : { customer_email: email }),
    client_reference_id: userId || (waitlistId ? `waitlist-${waitlistId}` : undefined),
    metadata,
    subscription_data: { metadata, description: `TogetherMore beta: ${terms.terms}` },
    custom_text: { submit: { message: `${terms.terms} Your price is ${terms.lock}.` } },
    success_url: `${origin}/welcome?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/?checkout=cancelled#founding`,
  });

  await query(
    `INSERT INTO beta_members (email, email_key, name, user_id, waitlist_id, checkout_session_id,
                               first_month_cents, locked_cents, regular_cents, lock_months)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (checkout_session_id) DO NOTHING`,
    [email, email.toLowerCase(), name, userId, waitlistId, session.id, s.betaPriceCents, s.lockedPriceCents, s.regularPriceCents, s.lockMonths],
  );
  console.log(`billing: checkout started (${session.id.slice(0, 16)}…)`);
  res.json({ url: session.url });
}

/** GET /api/beta/session?session_id=… → the result of a checkout, for the welcome page. Syncs it from Stripe. */
export async function checkoutResult(req, res) {
  if (!checkoutReady()) return res.status(503).json({ error: "Beta sign-up isn't set up." });
  const id = String(req.query.session_id || "");
  if (!/^cs_[A-Za-z0-9_]{8,250}$/.test(id)) return res.status(400).json({ error: "That link isn't valid." });
  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(id, { expand: ["subscription"] });
  } catch (err) {
    if (err.statusCode === 404) return res.status(404).json({ error: "We couldn't find that payment." });
    throw err;
  }
  const member = await syncSession(session);
  const s = await getSettings();
  res.json({ member: publicMember(member), appUrl: s.appUrl });
}

/** POST /api/stripe/webhook (raw body). Keeps beta_members in step with Stripe. */
export async function webhook(req, res) {
  if (!stripe || !WEBHOOK_SECRET) return res.status(503).send("Stripe webhook isn't configured");
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], WEBHOOK_SECRET);
  } catch (err) {
    console.warn("billing: webhook signature check failed:", err.message);
    return res.status(400).send("Bad signature");
  }
  try {
    const obj = event.data.object;
    if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
      if (obj.mode === "subscription") await syncSession(await stripe.checkout.sessions.retrieve(obj.id, { expand: ["subscription"] }));
    } else if (event.type.startsWith("customer.subscription.")) {
      await syncSubscription(obj);
    }
    res.json({ received: true });
  } catch (err) {
    console.error(`billing: webhook ${event.type} failed:`, err.message);
    res.status(500).send("Webhook handling failed"); // Stripe retries
  }
}

/** POST /api/beta/link { session_id? } (signed in): attaches beta payments to this Clerk account. */
export async function linkAccount(req, res) {
  if (!pool) return res.status(503).json({ error: "There's no database." });
  const user = req.user;
  if (user.local) return res.status(400).json({ error: "Sign in with a real account to link a membership." });
  const sessionId = String(req.body?.session_id || "");
  // A checkout this browser just completed (the session id only reaches the payer's browser), or any unclaimed
  // membership paid with one of this account's verified emails.
  const { rows } = await query(
    `UPDATE beta_members SET user_id = $1, updated_at = now()
     WHERE user_id IS NULL AND (checkout_session_id = $2 OR (email_key = ANY($3::text[]) AND status <> 'pending'))
     RETURNING *`,
    [user.id, sessionId, user.emails],
  );
  if (rows.length) console.log(`billing: linked ${rows.length} membership(s) to a Clerk account`);
  const members = await membersFor(user);
  res.json({ members: members.map(publicMember) });
}

/** GET /api/beta/me (signed in): this account's memberships. */
export async function myMembership(req, res) {
  if (!pool) return res.json({ members: [] });
  res.json({ members: (await membersFor(req.user)).map(publicMember) });
}

/** POST /api/beta/portal (signed in): a Stripe billing portal link to update the card or cancel. */
export async function billingPortal(req, res) {
  if (!checkoutReady()) return res.status(503).json({ error: "Billing isn't set up." });
  const member = (await membersFor(req.user)).find((m) => m.stripe_customer_id);
  if (!member) return res.status(404).json({ error: "We couldn't find a beta membership on this account." });
  const portal = await stripe.billingPortal.sessions.create({ customer: member.stripe_customer_id, return_url: `${siteOrigin(req)}/welcome` });
  res.json({ url: portal.url });
}

async function membersFor(user) {
  const { rows } = await query(
    `SELECT * FROM beta_members WHERE (user_id = $1 OR (user_id IS NULL AND email_key = ANY($2::text[]))) AND status <> 'pending'
     ORDER BY created_at DESC`,
    [user.id, user.emails || []],
  );
  return rows;
}

async function syncSession(session) {
  const sub = session.subscription && typeof session.subscription === "object" ? session.subscription : null;
  const md = session.metadata || {};
  const email = session.customer_details?.email || session.customer_email || null;
  const paid = session.status === "complete" && (session.payment_status === "paid" || session.payment_status === "no_payment_required");
  const status = sub?.status || (paid ? "active" : "pending");
  const lockMonths = intOr(md.lock_months, 0);
  const { rows } = await query(
    `INSERT INTO beta_members (email, email_key, name, user_id, waitlist_id, checkout_session_id, stripe_customer_id,
                               stripe_subscription_id, status, cancel_at_period_end, current_period_end, paid_at,
                               first_month_cents, locked_cents, regular_cents, lock_months, lock_ends_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
             CASE WHEN $16 > 0 AND $12::timestamptz IS NOT NULL THEN $12::timestamptz + make_interval(months => $16) END)
     ON CONFLICT (checkout_session_id) DO UPDATE SET
       email = COALESCE(EXCLUDED.email, beta_members.email), email_key = COALESCE(EXCLUDED.email_key, beta_members.email_key),
       user_id = COALESCE(beta_members.user_id, EXCLUDED.user_id),
       stripe_customer_id = EXCLUDED.stripe_customer_id, stripe_subscription_id = EXCLUDED.stripe_subscription_id,
       status = EXCLUDED.status, cancel_at_period_end = EXCLUDED.cancel_at_period_end,
       current_period_end = EXCLUDED.current_period_end, paid_at = COALESCE(beta_members.paid_at, EXCLUDED.paid_at),
       lock_ends_at = COALESCE(beta_members.lock_ends_at, EXCLUDED.lock_ends_at), updated_at = now()
     RETURNING *`,
    [
      email, email?.toLowerCase() || null, md.name || session.customer_details?.name || null, md.user_id || null,
      /^\d+$/.test(md.waitlist_id || "") ? md.waitlist_id : null, session.id,
      idOf(session.customer), idOf(session.subscription), status, Boolean(sub?.cancel_at_period_end), periodEnd(sub),
      paid ? new Date((session.created || Date.now() / 1000) * 1000) : null,
      intOr(md.first_month_cents, 0), intOr(md.locked_cents, 0), intOr(md.regular_cents, 0), lockMonths,
    ],
  );
  const member = rows[0];
  if (paid && member.email_key) {
    await query(`UPDATE waitlist SET status = 'beta', updated_at = now() WHERE email_key = $1`, [member.email_key]);
  }
  return member;
}

async function syncSubscription(sub) {
  const { rowCount } = await query(
    `UPDATE beta_members SET status = $2, cancel_at_period_end = $3, current_period_end = $4,
       canceled_at = $5, updated_at = now() WHERE stripe_subscription_id = $1`,
    [sub.id, sub.status, Boolean(sub.cancel_at_period_end), periodEnd(sub), sub.canceled_at ? new Date(sub.canceled_at * 1000) : null],
  );
  if (!rowCount) console.warn(`billing: no member for subscription ${sub.id.slice(0, 14)}… (its checkout will add it)`);
}

// One coupon per (discount, months), reused across members.
async function lockCoupon(amountOff, months) {
  const id = `tm-beta-lock-${amountOff}-${months}m`;
  try {
    return (await stripe.coupons.retrieve(id)).id;
  } catch (err) {
    if (err.statusCode !== 404) throw err;
  }
  try {
    const c = await stripe.coupons.create({ id, amount_off: amountOff, currency: "usd", duration: "repeating", duration_in_months: months, name: `Beta price, ${months} months` });
    return c.id;
  } catch (err) {
    if (err.code === "resource_already_exists") return id;
    throw err;
  }
}

function publicMember(m) {
  if (!m) return null;
  return {
    status: m.status,
    email: m.email,
    name: m.name,
    linked: Boolean(m.user_id),
    cancelAtPeriodEnd: m.cancel_at_period_end,
    currentPeriodEnd: m.current_period_end,
    lockEndsAt: m.lock_ends_at,
    terms: describe({ betaPriceCents: m.first_month_cents, lockedPriceCents: m.locked_cents, regularPriceCents: m.regular_cents, lockMonths: m.lock_months }),
    live: LIVE.includes(m.status),
  };
}

function siteOrigin(req) {
  if (process.env.PUBLIC_SITE_URL) return process.env.PUBLIC_SITE_URL.replace(/\/$/, "");
  return `${req.protocol}://${req.get("host")}`;
}
const idOf = (v) => (v && typeof v === "object" ? v.id : v) || null;
const intOr = (v, d) => (/^\d+$/.test(String(v ?? "")) ? Number(v) : d);
function periodEnd(sub) {
  const t = sub?.items?.data?.[0]?.current_period_end ?? sub?.current_period_end;
  return t ? new Date(t * 1000) : null;
}
function apiBase() {
  if (!process.env.STRIPE_API_BASE) return {};
  const u = new URL(process.env.STRIPE_API_BASE);
  return { host: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), protocol: u.protocol.replace(":", "") };
}
