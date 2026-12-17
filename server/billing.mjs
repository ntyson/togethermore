// The paid beta (founding members), through Stripe.
//
// 1. Checkout: a one-time payment for the first month (settings.betaPriceCents). The card is saved for later.
// 2. Right after the payment (the webhook, or the welcome page confirming it, whichever comes first) their monthly
//    subscription starts. Its trial covers the paid first month plus settings.freeMonths free months, so the next
//    payment is 1 + freeMonths months after they paid. Then the locked price for the rest of settings.lockMonths paid
//    months (0 = for as long as they stay), then the regular price. The lock is a repeating coupon worth
//    (regular - locked) for lockMonths + freeMonths months; a coupon's months count from when it's applied, trial
//    included, so a 12-month lock with 3 free months is 4 months of trial plus 11 paid months at the locked price.
//    If starting it fails, the member waits as "awaiting_activation" and /admin → Members has a Start button.
// 3. Beta access is separate: an admin gives it in /admin → Members (access_at); until then the welcome page says
//    we're letting founding members in first.
// Each member keeps the prices from the day they paid (stored on their row), so changing prices in /admin only affects
// new members.
//
// Variables: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET (webhook endpoint: POST /api/stripe/webhook).
// For tests only: STRIPE_API_BASE points the SDK at a fake Stripe (e.g. http://localhost:4400).
import Stripe from "stripe";
import { pool, query } from "./db.mjs";
import { getSettings, describe } from "./settings.mjs";

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY, apiBase()) : null;
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || "";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// awaiting_activation: paid the first month, waiting for us. Then Stripe's subscription status (trialing during the
// prepaid first month, then active, past_due, canceled…). refunded: the first payment was refunded before activation.
export const LIVE = ["awaiting_activation", "activating", "trialing", "active", "past_due"]; // counts as a current member
// awaiting_activation / activating: paid, subscription not started yet (normally only for a moment).
export const BILLING = ["trialing", "active", "past_due"]; // has a subscription that will bill

export const billingStatus = () => ({ stripe: Boolean(stripe), webhook: Boolean(WEBHOOK_SECRET), database: Boolean(pool) });
export const checkoutReady = () => Boolean(stripe && pool);

// Founding members: everyone who has paid their first month and is still a member (LIVE). There are only
// `foundingSpots` of them (set in /admin); checkout closes once they're all taken.
let foundingCache = { at: 0, value: null, pending: null };
async function countFounding() {
  const { rows } = await query(`SELECT count(*)::int AS n FROM beta_members WHERE status = ANY($1)`, [LIVE]);
  return rows[0].n;
}
/** The number of founding members, cached for a minute (null without a database, or if it can't be read). */
export async function foundingCount() {
  if (!pool) return null;
  if (Date.now() - foundingCache.at > 60_000) {
    foundingCache.pending ??= countFounding()
      .then((n) => { foundingCache.at = Date.now(); foundingCache.value = n; })
      .catch((err) => console.error("billing: couldn't count founding members:", err.message))
      .finally(() => { foundingCache.pending = null; });
    await foundingCache.pending;
  }
  return foundingCache.value;
}

/** POST /api/beta/checkout { email, name, waitlistId?, source? } → { url } of a Stripe Checkout page. */
export async function createCheckout(req, res) {
  if (!checkoutReady()) return res.status(503).json({ error: "Beta sign-up isn't open yet. You're on the waitlist, and we'll email you." });
  const s = await getSettings();
  if (!s.betaOpen) return res.status(409).json({ error: "The beta is full right now. You're on the waitlist, and we'll email you." });
  if ((await countFounding()) >= s.foundingSpots) {
    return res.status(409).json({ error: "All the founding spots are taken. You're on the waitlist, and we'll email you." });
  }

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
  const metadata = {
    source: "togethermore-beta", name, waitlist_id: waitlistId || "", user_id: userId || "",
    first_month_cents: String(s.betaPriceCents), locked_cents: String(s.lockedPriceCents),
    regular_cents: String(s.regularPriceCents), lock_months: String(s.lockMonths), free_months: String(s.freeMonths),
  };
  const origin = siteOrigin(req);
  const customer = existing[0]?.stripe_customer_id;

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: [
      {
        price_data: { currency: "usd", unit_amount: s.betaPriceCents, product_data: { name: "TogetherMore founding member: first month", description: terms.terms } },
        quantity: 1,
      },
    ],
    ...(customer ? { customer } : { customer_email: email, customer_creation: "always" }),
    // Save the card: the monthly payments after activation are charged to it.
    payment_intent_data: { setup_future_usage: "off_session", description: "TogetherMore founding member: first month", metadata },
    client_reference_id: userId || (waitlistId ? `waitlist-${waitlistId}` : undefined),
    metadata,
    custom_text: { submit: { message: `${terms.terms} Your price is ${terms.lock}.` } },
    success_url: `${origin}/welcome?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/?checkout=cancelled#founding`,
  });

  await query(
    `INSERT INTO beta_members (email, email_key, name, user_id, waitlist_id, checkout_session_id,
                               first_month_cents, locked_cents, regular_cents, lock_months, free_months)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (checkout_session_id) DO NOTHING`,
    [email, email.toLowerCase(), name, userId, waitlistId, session.id, s.betaPriceCents, s.lockedPriceCents, s.regularPriceCents, s.lockMonths, s.freeMonths],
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
    session = await stripe.checkout.sessions.retrieve(id, { expand: ["payment_intent"] });
  } catch (err) {
    if (err.statusCode === 404) return res.status(404).json({ error: "We couldn't find that payment." });
    throw err;
  }
  const member = await startIfPaid(await syncSession(session), { rethrow: false });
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
      if (obj.metadata?.source === "togethermore-beta") {
        // If the subscription can't be started, answer 500 so Stripe sends the event again later.
        await startIfPaid(await syncSession(await stripe.checkout.sessions.retrieve(obj.id, { expand: ["payment_intent"] })), { rethrow: true });
      }
    } else if (event.type.startsWith("customer.subscription.")) {
      await syncSubscription(obj);
    } else if (event.type === "charge.refunded") {
      await syncRefund(obj);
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
  const md = session.metadata || {};
  const pi = session.payment_intent && typeof session.payment_intent === "object" ? session.payment_intent : null;
  const email = session.customer_details?.email || session.customer_email || null;
  const paid = session.status === "complete" && session.payment_status === "paid";
  const { rows } = await query(
    `INSERT INTO beta_members (email, email_key, name, user_id, waitlist_id, checkout_session_id, stripe_customer_id,
                               stripe_payment_intent_id, stripe_payment_method_id, status, paid_at,
                               first_month_cents, locked_cents, regular_cents, lock_months, free_months)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     ON CONFLICT (checkout_session_id) DO UPDATE SET
       email = COALESCE(EXCLUDED.email, beta_members.email), email_key = COALESCE(EXCLUDED.email_key, beta_members.email_key),
       user_id = COALESCE(beta_members.user_id, EXCLUDED.user_id),
       stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, beta_members.stripe_customer_id),
       stripe_payment_intent_id = COALESCE(EXCLUDED.stripe_payment_intent_id, beta_members.stripe_payment_intent_id),
       stripe_payment_method_id = COALESCE(EXCLUDED.stripe_payment_method_id, beta_members.stripe_payment_method_id),
       -- only moves a pending checkout forward; never undoes an activation or a refund
       status = CASE WHEN beta_members.status = 'pending' THEN EXCLUDED.status ELSE beta_members.status END,
       paid_at = COALESCE(beta_members.paid_at, EXCLUDED.paid_at), updated_at = now()
     RETURNING *`,
    [
      email, email?.toLowerCase() || null, md.name || session.customer_details?.name || null, md.user_id || null,
      /^\d+$/.test(md.waitlist_id || "") ? md.waitlist_id : null, session.id,
      idOf(session.customer), idOf(session.payment_intent), idOf(pi?.payment_method),
      paid ? "awaiting_activation" : "pending", paid ? new Date() : null,
      intOr(md.first_month_cents, 0), intOr(md.locked_cents, 0), intOr(md.regular_cents, 0), intOr(md.lock_months, 0),
      intOr(md.free_months, 0),
    ],
  );
  const member = rows[0];
  if (paid && member.email_key) {
    await query(`UPDATE waitlist SET status = 'beta', updated_at = now() WHERE email_key = $1`, [member.email_key]);
  }
  return member;
}

/**
 * Starts a paid member's subscription if it hasn't started yet. rethrow: let a failure through (the webhook, so Stripe
 * retries); otherwise it's logged and the member is returned as is (the welcome page; /admin can start it later).
 */
async function startIfPaid(member, { rethrow }) {
  if (member?.status !== "awaiting_activation") return member;
  try {
    return await startMembership(member.id);
  } catch (err) {
    if (err.status === 409) return (await query(`SELECT * FROM beta_members WHERE id = $1`, [member.id])).rows[0]; // started elsewhere
    console.error(`billing: couldn't start member #${member.id}'s subscription:`, err.message);
    if (rethrow) throw err;
    return member;
  }
}

/**
 * Starts a member's monthly subscription. Its trial is the paid first month plus their free months, counted from when
 * they paid, so the next payment is 1 + free_months months after that. Runs by itself right after the payment; /admin
 * calls it to retry. Returns the updated row, or throws an error with .status (404, 409) for the admin page to show.
 */
export async function startMembership(id) {
  if (!stripe) throw httpError(503, "Stripe isn't set up.");
  const { rows } = await query(`SELECT * FROM beta_members WHERE id = $1`, [id]);
  const m = rows[0];
  if (!m) throw httpError(404, "There's no such member.");
  if (m.status !== "awaiting_activation") throw httpError(409, m.activated_at ? "This member's subscription has already started." : m.status === "activating" ? "This member's subscription is being started." : `This member's subscription can't be started (status: ${m.status}).`);
  if (!m.stripe_customer_id) throw httpError(409, "This member has no Stripe customer yet.");
  // Claim the row so the webhook, the welcome page and a click in /admin can't create two subscriptions.
  const claim = await query(`UPDATE beta_members SET status = 'activating', updated_at = now() WHERE id = $1 AND status = 'awaiting_activation'`, [id]);
  if (!claim.rowCount) throw httpError(409, "This member's subscription is being started.");
  try {
    if (m.stripe_payment_method_id) {
      await stripe.customers.update(m.stripe_customer_id, { invoice_settings: { default_payment_method: m.stripe_payment_method_id } });
    }
    const free = m.free_months || 0;
    const off = m.lock_months > 0 ? m.regular_cents - m.locked_cents : 0;
    // A lock of 1 month is just the paid first month; 0 means the locked price for good.
    const monthly = m.lock_months === 0 ? m.locked_cents : m.regular_cents;
    const coupon = off > 0 && m.lock_months > 1 ? await lockCoupon(off, m.lock_months + free) : null;
    const now = new Date();
    const paidAt = m.paid_at ? new Date(m.paid_at) : now;
    // The paid first month plus the free months. (If this is a late retry, at least an hour from now.)
    const firstBill = new Date(Math.max(addMonths(paidAt, 1 + free).getTime(), now.getTime() + 3600_000));
    const sub = await stripe.subscriptions.create(
      {
        customer: m.stripe_customer_id,
        items: [{ price_data: { currency: "usd", product: await membershipProduct(), recurring: { interval: "month" }, unit_amount: monthly }, quantity: 1 }],
        trial_end: Math.floor(firstBill.getTime() / 1000),
        ...(coupon ? { discounts: [{ coupon }] } : {}),
        description: "TogetherMore founding membership",
        metadata: { source: "togethermore-beta", member_id: String(m.id), free_months: String(free) },
      },
      { idempotencyKey: `tm-activate-${m.id}-${m.checkout_session_id}` },
    );
    const { rows: updated } = await query(
      `UPDATE beta_members SET status = $2, stripe_subscription_id = $3, activated_at = COALESCE(activated_at, $4),
         current_period_end = $5, cancel_at_period_end = $6, lock_ends_at = $7, first_bill_at = $8, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [m.id, sub.status, sub.id, now, periodEnd(sub), Boolean(sub.cancel_at_period_end),
        m.lock_months > 0 ? addMonths(paidAt, m.lock_months + free) : null, firstBill],
    );
    console.log(`billing: member #${m.id}'s subscription started (${sub.id.slice(0, 14)}…), first bill in ${1 + free} months`);
    return updated[0];
  } catch (err) {
    await query(`UPDATE beta_members SET status = 'awaiting_activation', updated_at = now() WHERE id = $1 AND status = 'activating'`, [id]);
    throw err;
  }
}

async function syncSubscription(sub) {
  const memberId = /^\d{1,18}$/.test(sub.metadata?.member_id || "") ? sub.metadata.member_id : null;
  const { rowCount } = await query(
    `UPDATE beta_members SET stripe_subscription_id = $1, status = $2, cancel_at_period_end = $3, current_period_end = $4,
       canceled_at = $5, updated_at = now()
     WHERE stripe_subscription_id = $1 OR (stripe_subscription_id IS NULL AND status = 'activating' AND id = $6::bigint)`,
    [sub.id, sub.status, Boolean(sub.cancel_at_period_end), periodEnd(sub), sub.canceled_at ? new Date(sub.canceled_at * 1000) : null, memberId],
  );
  if (!rowCount) console.warn(`billing: no member for subscription ${sub.id.slice(0, 14)}…`);
}

// A first payment refunded in full (in the Stripe dashboard) before the subscription started: they're no longer a member.
// Once it has started, cancel the subscription in Stripe too (that arrives as customer.subscription.deleted).
async function syncRefund(charge) {
  if (!charge.refunded || !charge.payment_intent) return;
  const { rowCount } = await query(
    `UPDATE beta_members SET status = 'refunded', updated_at = now() WHERE stripe_payment_intent_id = $1 AND status = 'awaiting_activation'`,
    [idOf(charge.payment_intent)],
  );
  if (rowCount) console.log("billing: a first payment was refunded before the subscription started");
}

// The Stripe product the subscriptions are for, created once with a fixed id.
async function membershipProduct() {
  const id = "togethermore-beta-membership";
  try {
    return (await stripe.products.retrieve(id)).id;
  } catch (err) {
    if (err.statusCode !== 404) throw err;
  }
  try {
    return (await stripe.products.create({ id, name: "TogetherMore beta membership" })).id;
  } catch (err) {
    if (err.code === "resource_already_exists") return id;
    throw err;
  }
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
    started: Boolean(m.activated_at), // the subscription has started
    startedAt: m.activated_at,
    firstBillAt: m.first_bill_at, // the first payment after the paid month and the free months
    waiting: m.status === "awaiting_activation" || m.status === "activating", // paid, subscription not started yet
    access: Boolean(m.access_at), // beta access given in /admin
    accessAt: m.access_at,
    terms: describe({ betaPriceCents: m.first_month_cents, lockedPriceCents: m.locked_cents, regularPriceCents: m.regular_cents, lockMonths: m.lock_months, freeMonths: m.free_months }),
    live: LIVE.includes(m.status),
  };
}

function siteOrigin(req) {
  if (process.env.PUBLIC_SITE_URL) return process.env.PUBLIC_SITE_URL.replace(/\/$/, "");
  return `${req.protocol}://${req.get("host")}`;
}
function addMonths(date, n) {
  const d = new Date(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d;
}
const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true });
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
