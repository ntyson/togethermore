// The paid beta (founding members), through Easy Pay Direct (EPD Commerce; the API client is server/epd.mjs).
//
// 1. Checkout happens on our own page. The browser collects the card with EPD Elements (a secure card field from
//    js.epd.com: the card number goes straight to EPD, never to us) and sends us a single-use card_token. We find or
//    create the EPD customer, save the card on it, and charge the first month (settings.betaPriceCents) as an EPD
//    order. Their membership starts the moment that payment succeeds.
// 2. Monthly billing. An EPD subscription charges as soon as it's created and has no free trial, so this server
//    starts it when it's due: 1 + freeMonths months after they paid. An hourly sweep (runSweep) creates it on a
//    monthly plan ("Subscription Template", made in EPD's Merchant Portal) at the regular price, with a repeating
//    amount-off coupon that keeps it at the locked price for the rest of their lockMonths paid months. (lockMonths 0 =
//    a plan at the locked price, for as long as they stay.) From then on EPD bills, retries and sends dunning emails.
//    If that first monthly charge is declined we cancel the new subscription and try again after 1, 3 and 7 days;
//    the member can update their card on the welcome page (which retries at once), and /admin has Retry payment.
// 3. Beta access is separate: an admin gives it in /admin → Founding members (access_at).
// 4. Cancelling (welcome page): no more charges, and they keep what they've paid for until it runs out
//    (current_period_end); then the sweep marks them canceled. EPD cancels immediately, so we cancel there at once.
// 5. Refunds are made in EPD's portal. A fully refunded first payment ends the membership (webhook order.refunded).
// Each member keeps the prices from the day they paid (stored on their row), so changing prices in /admin only affects
// new members.
import crypto from "node:crypto";
import { pool, query } from "./db.mjs";
import { getSettings, describe, money } from "./settings.mjs";
import { epd, listAll, configured, mode, keyProblem, verifySignature, EpdError, PUBLISHABLE_KEY, WEBHOOK_SECRET, JS_URL } from "./epd.mjs";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DAY = 86400e3;
// Days to wait after a declined first monthly payment before trying again. After the last one, an admin or the member
// (by updating their card) has to retry.
const RETRY_DAYS = [1, 3, 7];

// pending: checkout started, not paid (last_payment_error says why, if the card was declined).
// member: paid; in their first month or their free months, before monthly billing starts.
// starting: monthly billing is being started (a moment). active: an EPD subscription bills them each month.
// past_due: a payment failed; we (first monthly payment) or EPD (later ones) will retry.
// canceled, refunded: no longer members.
export const LIVE = ["member", "starting", "active", "past_due"]; // counts as a current founding member

export const billingStatus = () => ({
  epd: configured(), publishable: Boolean(PUBLISHABLE_KEY), webhook: Boolean(WEBHOOK_SECRET), database: Boolean(pool),
  mode: mode(), problem: keyProblem(),
});
export const checkoutReady = () => Boolean(configured() && PUBLISHABLE_KEY && pool && !keyProblem());
/** What the page needs to show EPD's card field (the publishable key can only tokenize a card). */
export const paymentConfig = () => (checkoutReady() ? { provider: "epd", publishableKey: PUBLISHABLE_KEY, jsUrl: JS_URL, sandbox: mode() === "test" } : null);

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

/**
 * POST /api/beta/checkout { email, name, phone, cardToken, waitlistId?, source? }: charges the first month.
 * → { url } of the welcome page, or { error, fields?, declined? } (402 when the card was declined or couldn't be saved).
 */
export async function createCheckout(req, res) {
  if (!checkoutReady()) return res.status(503).json({ error: "Founding-member sign-up isn't open yet. You're on the waitlist, and we'll email you." });
  const s = await getSettings();
  if (!s.betaOpen) return res.status(409).json({ error: "The beta is full right now. You're on the waitlist, and we'll email you." });
  if ((await countFounding()) >= s.foundingSpots) {
    return res.status(409).json({ error: "All the founding spots are taken. You're on the waitlist, and we'll email you." });
  }

  const body = req.body || {};
  const email = String(body.email || "").trim().slice(0, 254) || req.user?.email || "";
  const name = String(body.name || "").trim().replace(/\s+/g, " ").slice(0, 200) || req.user?.name || "";
  const names = splitName(name);
  const phone = normalizePhone(body.phone);
  const cardToken = String(body.cardToken || "");
  const fields = {};
  if (!EMAIL_RE.test(email)) fields.email = "Please enter a valid email address.";
  if (!names) fields.name = "Please enter your first and last name, as they appear on your card.";
  if (!phone) fields.phone = "Please enter a mobile number we can reach you on, like (555) 123-4567.";
  if (!/^cct_[A-Za-z0-9_-]{6,300}$/.test(cardToken)) fields.card = "Please enter your card details.";
  if (Object.keys(fields).length) return res.status(400).json({ error: Object.values(fields)[0], fields });
  if (rateLimited(`checkout:${clientIp(req)}`)) return res.status(429).json({ error: "Too many attempts. Please wait a few minutes and try again." });

  const waitlistId = /^\d{1,18}$/.test(String(body.waitlistId || "")) ? String(body.waitlistId) : null;
  const userId = req.user && !req.user.local ? req.user.id : null;
  const emailKey = email.toLowerCase();

  const { rows: existing } = await query(
    `SELECT id FROM beta_members WHERE email_key = $1 AND status = ANY($2) LIMIT 1`, [emailKey, LIVE],
  );
  if (existing[0]) return res.status(409).json({ error: "You're already a founding member with this email. Sign in to manage your membership.", member: true });

  // 1. The EPD customer and their card.
  const checkoutId = "chk_" + crypto.randomBytes(18).toString("base64url");
  let customer, pm;
  try {
    customer = await findOrCreateCustomer({ email, ...names, phone });
    // A payment that went through while we lost the answer (say, a timeout): finish that one rather than charge again.
    const earlier = await finishLostPayment(customer.id, emailKey);
    if (earlier) return res.json({ url: `/welcome?checkout=${encodeURIComponent(earlier.checkout_id)}` });
    pm = await epd("POST", `/customers/${customer.id}/payment_methods`, {
      key: `tm-card-${checkoutId}`,
      body: { card_token: cardToken, set_as_default: true, update_subscriptions: true, billing_details: { name, email, phone } },
    });
  } catch (err) {
    return checkoutError(res, err, "card");
  }

  // 2. Our record of the checkout, with the terms they're agreeing to.
  const { rows } = await query(
    `INSERT INTO beta_members (email, email_key, name, phone, user_id, waitlist_id, checkout_id, epd_customer_id,
                               epd_payment_method_id, card_brand, card_last4,
                               first_month_cents, locked_cents, regular_cents, lock_months, free_months)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING *`,
    [email, emailKey, name, phone, userId, waitlistId, checkoutId, customer.id, pm.id, pm.card?.brand || null, pm.card?.last4 || null,
      s.betaPriceCents, s.lockedPriceCents, s.regularPriceCents, s.lockMonths, s.freeMonths],
  );
  const member = rows[0];

  // 3. The first month: creating the order is the charge.
  let order;
  try {
    const product = await firstMonthProduct(s.betaPriceCents);
    order = await epd("POST", "/orders", {
      key: `tm-first-${checkoutId}`,
      body: {
        customer_id: customer.id, payment_method_id: pm.id, items: [{ product_id: product, quantity: 1 }], currency: "usd",
        description: "TogetherMore founding member: first month",
        metadata: { source: "togethermore-beta", member_id: String(member.id), checkout_id: checkoutId },
      },
    });
  } catch (err) {
    await query(`UPDATE beta_members SET last_payment_error = $2, updated_at = now() WHERE id = $1`, [member.id, String(err.message).slice(0, 400)]);
    return checkoutError(res, err, "order");
  }
  const after = await recordFirstOrder(member, order);
  if (order.status === "failed") {
    console.log(`billing: checkout #${member.id} declined (${order.failure_code || "no code"})`);
    return res.status(402).json({ error: declineMessage(order.failure_code), declined: true, fields: { card: declineMessage(order.failure_code) } });
  }
  console.log(`billing: checkout #${member.id} ${after.status === "member" ? "paid" : `is ${order.status}`}`);
  res.json({ url: `/welcome?checkout=${encodeURIComponent(checkoutId)}` });
}

/** GET /api/beta/session?checkout=… → the result of a checkout, for the welcome page (checks EPD if it's still pending). */
export async function checkoutResult(req, res) {
  if (!pool) return res.status(503).json({ error: "Founding-member sign-up isn't set up." });
  const id = String(req.query.checkout || "");
  if (!/^chk_[A-Za-z0-9_-]{16,60}$/.test(id)) return res.status(400).json({ error: "That link isn't valid." });
  let m = (await query(`SELECT * FROM beta_members WHERE checkout_id = $1`, [id])).rows[0];
  if (!m) return res.status(404).json({ error: "We couldn't find that payment." });
  if (m.status === "pending" && m.epd_order_id && configured()) {
    try {
      m = await recordFirstOrder(m, await epd("GET", `/orders/${encodeURIComponent(m.epd_order_id)}`));
    } catch (err) {
      console.warn(`billing: couldn't check checkout #${m.id} with EPD: ${describeError(err)}`);
    }
  }
  const s = await getSettings();
  res.json({ member: publicMember(m), appUrl: s.appUrl });
}

/** POST /api/epd/webhook (raw body). Keeps beta_members in step with EPD. Each event is re-read from the API. */
export async function webhook(req, res) {
  if (!configured() || !WEBHOOK_SECRET) return res.status(503).send("EPD webhook isn't configured");
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!verifySignature(raw, req.get("EPD-Signature"))) {
    console.warn("billing: webhook signature check failed");
    return res.status(400).send("Bad signature");
  }
  let event;
  try {
    event = JSON.parse(raw.toString("utf8"));
  } catch {
    return res.status(400).send("Bad JSON");
  }
  const type = String(event?.type || req.get("EPD-Webhook-Event-Type") || "");
  const id = String(event?.data?.object?.id || "");
  try {
    if (pool && /^[A-Za-z0-9_-]{1,100}$/.test(id)) {
      if (type.startsWith("order.")) await syncOrder(id);
      else if (type.startsWith("subscription.")) await syncSubscription(id);
    }
    res.json({ received: true });
  } catch (err) {
    console.error(`billing: webhook ${type} failed: ${describeError(err)}`);
    res.status(500).send("Webhook handling failed"); // EPD retries
  }
}

/** POST /api/beta/link { checkout? } (signed in): attaches founding memberships to this Clerk account. */
export async function linkAccount(req, res) {
  if (!pool) return res.status(503).json({ error: "There's no database." });
  const user = req.user;
  if (user.local) return res.status(400).json({ error: "Sign in with a real account to link a membership." });
  const checkoutId = String(req.body?.checkout || "");
  // A checkout this browser just completed (the checkout id only reaches the payer's browser), or any unclaimed
  // membership paid with one of this account's verified emails.
  const { rows } = await query(
    `UPDATE beta_members SET user_id = $1, updated_at = now()
     WHERE user_id IS NULL AND ((checkout_id = $2 AND $2 <> '') OR (email_key = ANY($3::text[]) AND status <> 'pending'))
     RETURNING *`,
    [user.id, checkoutId, user.emails],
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

/** POST /api/beta/card { cardToken } (signed in): saves a new card, and retries a failed payment with it. */
export async function updateCard(req, res) {
  if (!checkoutReady()) return res.status(503).json({ error: "Billing isn't set up." });
  const cardToken = String(req.body?.cardToken || "");
  if (!/^cct_[A-Za-z0-9_-]{6,300}$/.test(cardToken)) return res.status(400).json({ error: "Please enter your card details." });
  const m = (await membersFor(req.user)).find((x) => LIVE.includes(x.status) && x.epd_customer_id);
  if (!m) return res.status(404).json({ error: "We couldn't find a current founding membership on this account." });
  if (rateLimited(`card:${req.user.id}`)) return res.status(429).json({ error: "Too many attempts. Please wait a few minutes and try again." });
  let pm;
  try {
    pm = await epd("POST", `/customers/${m.epd_customer_id}/payment_methods`, {
      key: `tm-card-${crypto.randomUUID()}`,
      body: { card_token: cardToken, set_as_default: true, update_subscriptions: true, billing_details: { name: m.name, email: m.email, phone: m.phone } },
    });
  } catch (err) {
    return checkoutError(res, err, "card");
  }
  let row = (await query(
    `UPDATE beta_members SET epd_payment_method_id = $2, card_brand = $3, card_last4 = $4, updated_at = now() WHERE id = $1 RETURNING *`,
    [m.id, pm.id, pm.card?.brand || null, pm.card?.last4 || null],
  )).rows[0];
  console.log(`billing: member #${m.id} updated their card`);
  let retried = null;
  if (row.status === "past_due" && (row.epd_subscription_id || !row.first_bill_at || new Date(row.first_bill_at) <= new Date())) {
    try {
      row = await retryPayment(row.id);
      retried = row.status === "active";
    } catch (err) {
      console.error(`billing: retrying member #${m.id}'s payment on their new card failed: ${describeError(err)}`);
      row = (await query(`SELECT * FROM beta_members WHERE id = $1`, [m.id])).rows[0];
      retried = false;
    }
  }
  res.json({ member: publicMember(row), retried });
}

/** POST /api/beta/cancel (signed in): cancels their membership. They keep what they've paid for until it runs out. */
export async function cancelMine(req, res) {
  if (!pool) return res.status(503).json({ error: "There's no database." });
  const m = (await membersFor(req.user)).find((x) => LIVE.includes(x.status));
  if (!m) return res.status(404).json({ error: "We couldn't find a current founding membership on this account." });
  if (m.cancel_at_period_end) return res.json({ member: publicMember(m) });
  const row = await cancelMembership(m.id, { immediately: false });
  console.log(`billing: member #${m.id} canceled their membership`);
  res.json({ member: publicMember(row) });
}

async function membersFor(user) {
  const { rows } = await query(
    `SELECT * FROM beta_members WHERE (user_id = $1 OR (user_id IS NULL AND email_key = ANY($2::text[]))) AND status <> 'pending'
     ORDER BY created_at DESC`,
    [user.id, user.emails || []],
  );
  return rows;
}

// ---------- the first payment ----------

async function findOrCreateCustomer({ email, first, last, phone }) {
  const found = await epd("GET", "/customers", { query: { email, limit: 1 } });
  if (found?.data?.[0]) return found.data[0];
  try {
    return await epd("POST", "/customers", {
      key: `tm-cust-${crypto.createHash("sha256").update(`${email.toLowerCase()}|${phone}`).digest("hex").slice(0, 40)}`,
      body: { email, first_name: first, last_name: last, phone, metadata: { source: "togethermore" } },
    });
  } catch (err) {
    if (err.status !== 409) throw err;
    // Email and phone are each unique in EPD: either someone just made this customer, or the phone is on another one.
    const again = await epd("GET", "/customers", { query: { email, limit: 1 } });
    if (again?.data?.[0]) return again.data[0];
    throw httpError(409, "That phone number is already on another membership. Please use a different number.", { fields: { phone: "That phone number is already on another membership. Please use a different number." } });
  }
}

/** A recent checkout of this customer that EPD charged but we didn't record (the answer was lost). Records it. */
async function finishLostPayment(customerId, emailKey) {
  const { rows } = await query(
    `SELECT * FROM beta_members WHERE email_key = $1 AND epd_customer_id = $2 AND status = 'pending' AND created_at > now() - interval '2 days'
     ORDER BY created_at DESC LIMIT 5`,
    [emailKey, customerId],
  );
  if (!rows.length) return null;
  const orders = await epd("GET", "/orders", { query: { customer_id: customerId, status: "succeeded,pending", limit: 20 } });
  for (const order of orders?.data || []) {
    const m = rows.find((r) => order.id === r.epd_order_id || order.metadata?.checkout_id === r.checkout_id);
    if (m && order.metadata?.source === "togethermore-beta") {
      const after = await recordFirstOrder(m, order);
      if (LIVE.includes(after.status) || order.status === "pending") {
        console.log(`billing: checkout #${m.id} had already gone through; not charging again`);
        return after;
      }
    }
  }
  return null;
}

async function recordFirstOrder(member, order) {
  if (member.status !== "pending") return member;
  const failed = order.status === "failed";
  const { rows } = await query(
    `UPDATE beta_members SET epd_order_id = $2, last_payment_error = $3, updated_at = now() WHERE id = $1 RETURNING *`,
    [member.id, order.id, failed ? String(order.failure_reason || order.failure_code || "Declined").slice(0, 400) : null],
  );
  return order.status === "succeeded" ? markPaid(rows[0]) : rows[0];
}

/** The first month is paid: they're a founding member from now. Monthly billing starts after the free months. */
async function markPaid(m) {
  const paidAt = new Date();
  const free = m.free_months || 0;
  const firstBill = addMonths(paidAt, 1 + free);
  const { rows } = await query(
    `UPDATE beta_members SET status = 'member', paid_at = $2, first_bill_at = $3, lock_ends_at = $4, last_payment_error = NULL, updated_at = now()
     WHERE id = $1 AND status = 'pending' RETURNING *`,
    [m.id, paidAt, firstBill, m.lock_months > 0 ? addMonths(paidAt, m.lock_months + free) : null],
  );
  if (!rows[0]) return (await query(`SELECT * FROM beta_members WHERE id = $1`, [m.id])).rows[0]; // recorded elsewhere first
  if (rows[0].email_key) await query(`UPDATE waitlist SET status = 'beta', updated_at = now() WHERE email_key = $1`, [rows[0].email_key]);
  foundingCache.at = 0;
  console.log(`billing: member #${m.id} paid their first month; monthly billing starts ${day(firstBill)}`);
  return rows[0];
}

// ---------- monthly billing ----------

let sweeping = false;
/** Ends memberships whose paid time is over after cancelling, and starts monthly billing that's due. Runs hourly. */
export async function runSweep() {
  if (!pool || sweeping) return;
  sweeping = true;
  try {
    const ended = await query(
      `UPDATE beta_members SET status = 'canceled', updated_at = now()
       WHERE cancel_at_period_end AND current_period_end <= now() AND status = ANY($1) RETURNING id`,
      [LIVE],
    );
    for (const { id } of ended.rows) console.log(`billing: member #${id}'s membership has ended (they canceled)`);
    if (ended.rowCount) foundingCache.at = 0;
    // A start that was cut off halfway (say, a redeploy): try again. The same idempotency key makes EPD return the
    // subscription it may already have made.
    await query(
      `UPDATE beta_members SET status = CASE WHEN bill_attempts > 0 THEN 'past_due' ELSE 'member' END, updated_at = now()
       WHERE status = 'starting' AND updated_at < now() - interval '15 minutes'`,
    );
    if (!configured()) return;
    const due = await query(
      `SELECT id FROM beta_members
       WHERE status IN ('member', 'past_due') AND epd_subscription_id IS NULL AND NOT cancel_at_period_end AND first_bill_at <= now()
         AND (next_attempt_at IS NULL OR next_attempt_at <= now()) AND bill_attempts <= $1
       ORDER BY first_bill_at LIMIT 50`,
      [RETRY_DAYS.length],
    );
    for (const { id } of due.rows) {
      try {
        await startBilling(id);
      } catch (err) {
        console.error(`billing: couldn't start member #${id}'s monthly billing: ${describeError(err)}`);
      }
    }
  } finally {
    sweeping = false;
  }
}

/** Runs the sweep shortly after start, then every hour. */
export function startSweeps() {
  if (!pool) return;
  const run = () => runSweep().catch((err) => console.error("billing: sweep failed:", err.message));
  setTimeout(run, Number(process.env.BILLING_SWEEP_DELAY_MS) || 20_000).unref();
  setInterval(run, Number(process.env.BILLING_SWEEP_EVERY_MS) || 3600e3).unref(); // the variable is for tests
}

/**
 * Creates a member's EPD subscription: their first monthly payment is charged now. Returns the updated row (status
 * "active", or "past_due" if the card was declined). Throws an error with .status for the admin page (409: not due
 * yet, already started, no plan…).
 */
export async function startBilling(id) {
  if (!configured()) throw httpError(503, "EPD isn't set up (EPD_SECRET_KEY).");
  const m = (await query(`SELECT * FROM beta_members WHERE id = $1`, [id])).rows[0];
  if (!m) throw httpError(404, "There's no such member.");
  if (m.epd_subscription_id) throw httpError(409, "Monthly billing has already started for this member.");
  if (m.status === "starting") throw httpError(409, "Monthly billing is being started for this member right now.");
  if (!["member", "past_due"].includes(m.status)) throw httpError(409, `This member can't be billed (status: ${m.status}).`);
  if (m.cancel_at_period_end) throw httpError(409, "This member has canceled.");
  if (!m.epd_customer_id || !m.epd_payment_method_id) throw httpError(409, "This member has no card saved in EPD.");
  if (m.first_bill_at && new Date(m.first_bill_at) > new Date()) {
    throw httpError(409, `Their first monthly payment isn't due until ${day(m.first_bill_at)}. It will be charged automatically then.`);
  }
  // Claim the row so the sweep, a card update and a click in /admin can't start two subscriptions.
  const claim = await query(
    `UPDATE beta_members SET status = 'starting', updated_at = now()
     WHERE id = $1 AND status = $2 AND epd_subscription_id IS NULL AND NOT cancel_at_period_end`,
    [id, m.status],
  );
  if (!claim.rowCount) throw httpError(409, "Monthly billing is being started for this member right now.");
  const now = new Date();
  try {
    // lockMonths 0: the locked price for good. 1: just the paid first month. More: a coupon for the rest of them.
    const plan = await monthlyPlan(m.lock_months === 0 ? m.locked_cents : m.regular_cents);
    const off = m.lock_months > 1 ? m.regular_cents - m.locked_cents : 0;
    const cycles = off > 0 && m.lock_ends_at ? lockedCycles(now, new Date(m.lock_ends_at)) : 0;
    const coupon = cycles > 0 ? await lockCoupon(off, cycles) : null;
    const sub = await epd("POST", "/subscriptions", {
      key: `tm-sub-${String(m.checkout_id || m.id).slice(4, 20)}-${m.id}-${m.bill_serial}`,
      body: {
        customer_id: m.epd_customer_id, plan_id: plan.id, payment_method_id: m.epd_payment_method_id,
        billing_cycle: { interval: "month", interval_count: 1 },
        ...(coupon ? { coupon_code: coupon } : {}),
      },
    });
    if (sub.status === "failed") {
      // EPD doesn't retry a subscription's first charge. Cancel this one and make a new one when we try again.
      await cancelEpdSubscription(sub.id);
      const attempts = m.bill_attempts + 1;
      const next = attempts <= RETRY_DAYS.length ? new Date(now.getTime() + RETRY_DAYS[attempts - 1] * DAY) : null;
      const { rows } = await query(
        `UPDATE beta_members SET status = 'past_due', bill_attempts = $2, bill_serial = bill_serial + 1, next_attempt_at = $3,
           last_payment_error = $4, updated_at = now() WHERE id = $1 RETURNING *`,
        [m.id, attempts, next, String(sub.failure_reason || "The card was declined.").slice(0, 400)],
      );
      console.warn(`billing: member #${m.id}'s first monthly payment was declined (attempt ${attempts})${next ? `; trying again ${day(next)}` : "; no more automatic retries"}`);
      return rows[0];
    }
    const { rows } = await query(
      `UPDATE beta_members SET status = $2, epd_subscription_id = $3, activated_at = COALESCE(activated_at, now()), current_period_end = $4,
         bill_attempts = 0, bill_serial = bill_serial + 1, next_attempt_at = NULL, last_payment_error = NULL, failed_order_id = NULL, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [m.id, sub.status === "past_due" ? "past_due" : "active", sub.id, sub.next_billing_date || sub.current_period_end || null],
    );
    console.log(`billing: member #${m.id}'s monthly billing started (${coupon ? `${cycles} more months at the locked price` : "no lock coupon"})`);
    return rows[0];
  } catch (err) {
    // Not a decline (EPD unreachable, no matching plan…): put them back as they were and try again in an hour.
    await query(
      `UPDATE beta_members SET status = $2, next_attempt_at = $3, last_payment_error = $4, updated_at = now() WHERE id = $1 AND status = 'starting'`,
      [m.id, m.status, new Date(now.getTime() + 3600e3), String(err.message).slice(0, 400)],
    );
    throw err;
  }
}

/** Retries a member's failed payment: the first monthly one (a new subscription) or a later one (EPD's failed order). */
export async function retryPayment(id) {
  const m = (await query(`SELECT * FROM beta_members WHERE id = $1`, [id])).rows[0];
  if (!m) throw httpError(404, "There's no such member.");
  if (!m.epd_subscription_id) {
    await query(`UPDATE beta_members SET bill_attempts = 0, next_attempt_at = NULL, updated_at = now() WHERE id = $1 AND epd_subscription_id IS NULL`, [id]);
    return startBilling(id);
  }
  if (m.status !== "past_due" || !m.failed_order_id) throw httpError(409, "There's no failed payment to retry for this member.");
  // Make sure the subscription charges their newest card, then charge the failed month again.
  await epd("PATCH", `/subscriptions/${m.epd_subscription_id}`, { key: `tm-subpm-${crypto.randomUUID()}`, body: { payment_method_id: m.epd_payment_method_id } })
    .catch((err) => console.warn(`billing: couldn't set member #${m.id}'s card on their subscription: ${describeError(err)}`));
  const order = await epd("POST", `/orders/${m.failed_order_id}/retry`, { key: `tm-retry-${crypto.randomUUID()}` });
  const ok = order.status === "succeeded";
  const { rows } = await query(
    ok
      ? `UPDATE beta_members SET status = 'active', last_payment_error = NULL, failed_order_id = NULL, updated_at = now() WHERE id = $1 RETURNING *`
      : `UPDATE beta_members SET last_payment_error = $2, updated_at = now() WHERE id = $1 RETURNING *`,
    ok ? [m.id] : [m.id, String(order.failure_reason || "The card was declined.").slice(0, 400)],
  );
  console.log(`billing: member #${m.id}'s failed payment was retried: ${ok ? "paid" : "declined again"}`);
  return rows[0];
}

/**
 * Cancels a membership. EPD stops billing at once. immediately: it ends now (an admin, or a payment that's failing);
 * otherwise they keep what they've paid for until it runs out, and the sweep ends it then.
 */
export async function cancelMembership(id, { immediately }) {
  const m = (await query(`SELECT * FROM beta_members WHERE id = $1`, [id])).rows[0];
  if (!m) throw httpError(404, "There's no such member.");
  if (!LIVE.includes(m.status)) throw httpError(409, "This membership has already ended.");
  if (m.status === "starting") throw httpError(409, "We're taking a payment for this membership right now. Please try again in a minute.");
  if (m.epd_subscription_id) await cancelEpdSubscription(m.epd_subscription_id);
  const paidUntil = m.epd_subscription_id ? m.current_period_end : m.first_bill_at;
  const endNow = immediately || m.status === "past_due" || !paidUntil || new Date(paidUntil) <= new Date();
  const { rows } = await query(
    endNow
      ? `UPDATE beta_members SET status = 'canceled', cancel_at_period_end = false, canceled_at = now(), updated_at = now() WHERE id = $1 RETURNING *`
      : `UPDATE beta_members SET cancel_at_period_end = true, current_period_end = $2, canceled_at = now(), updated_at = now() WHERE id = $1 RETURNING *`,
    endNow ? [m.id] : [m.id, paidUntil],
  );
  foundingCache.at = 0;
  return rows[0];
}

async function cancelEpdSubscription(subId) {
  try {
    await epd("DELETE", `/subscriptions/${encodeURIComponent(subId)}`, { key: `tm-subend-${subId}`.slice(0, 64) });
  } catch (err) {
    if (![404, 409].includes(err.status)) throw err; // 409: already canceled or completed
  }
}

// ---------- webhooks ----------

async function syncOrder(orderId) {
  let order;
  try {
    order = await epd("GET", `/orders/${encodeURIComponent(orderId)}`);
  } catch (err) {
    if (err.status === 404) return; // e.g. EPD's test event
    throw err;
  }
  if (order.subscription_id) {
    const m = (await query(`SELECT * FROM beta_members WHERE epd_subscription_id = $1`, [order.subscription_id])).rows[0];
    if (!m) return; // a subscription we're still recording (startBilling saves it), or not ours
    if (order.status === "succeeded") {
      await query(
        `UPDATE beta_members SET status = CASE WHEN status = 'past_due' THEN 'active' ELSE status END, last_payment_error = NULL,
           failed_order_id = NULL, updated_at = now() WHERE id = $1`,
        [m.id],
      );
      await syncSubscription(order.subscription_id);
    } else if (order.status === "failed") {
      await query(
        `UPDATE beta_members SET status = CASE WHEN status = 'active' THEN 'past_due' ELSE status END, last_payment_error = $2,
           failed_order_id = $3, updated_at = now() WHERE id = $1`,
        [m.id, String(order.failure_reason || order.failure_code || "The card was declined.").slice(0, 400), order.id],
      );
      console.warn(`billing: member #${m.id}'s monthly payment failed (${order.failure_code || "no code"})`);
    }
    return;
  }
  // The first month: one of our checkouts.
  const memberId = order.metadata?.source === "togethermore-beta" && /^\d{1,18}$/.test(order.metadata?.member_id || "") ? order.metadata.member_id : null;
  const m = (await query(
    `SELECT * FROM beta_members WHERE epd_order_id = $1 OR id = $2::bigint ORDER BY (epd_order_id IS NOT DISTINCT FROM $1) DESC LIMIT 1`,
    [order.id, memberId],
  )).rows[0];
  if (!m || (m.epd_order_id && m.epd_order_id !== order.id)) return;
  if (m.status === "pending") {
    await recordFirstOrder(m, order);
  } else if (order.status === "refunded" && LIVE.includes(m.status)) {
    // The first payment was refunded in full: they're no longer a member.
    if (m.epd_subscription_id) await cancelEpdSubscription(m.epd_subscription_id);
    await query(`UPDATE beta_members SET status = 'refunded', cancel_at_period_end = false, canceled_at = COALESCE(canceled_at, now()), updated_at = now() WHERE id = $1`, [m.id]);
    foundingCache.at = 0;
    console.log(`billing: member #${m.id}'s first payment was refunded; their membership has ended`);
  }
}

async function syncSubscription(subId) {
  const m = (await query(`SELECT * FROM beta_members WHERE epd_subscription_id = $1`, [subId])).rows[0];
  if (!m) return;
  let sub;
  try {
    sub = await epd("GET", `/subscriptions/${encodeURIComponent(subId)}`);
  } catch (err) {
    if (err.status === 404) return;
    throw err;
  }
  let status = m.status;
  if (sub.status === "canceled" || sub.status === "completed") {
    // A member who canceled keeps what they paid for (we canceled it in EPD ourselves); otherwise it's over.
    const keeps = m.cancel_at_period_end && m.current_period_end && new Date(m.current_period_end) > new Date();
    if (LIVE.includes(m.status) && !keeps) status = "canceled";
  } else if (sub.status === "active" && LIVE.includes(m.status)) status = "active";
  else if ((sub.status === "past_due" || sub.status === "failed") && LIVE.includes(m.status)) status = "past_due";
  await query(
    `UPDATE beta_members SET status = $2,
       current_period_end = CASE WHEN cancel_at_period_end THEN current_period_end ELSE COALESCE($3, current_period_end) END,
       canceled_at = CASE WHEN $2 = 'canceled' THEN COALESCE(canceled_at, $4, now()) ELSE canceled_at END,
       last_payment_error = CASE WHEN $2 = 'active' THEN NULL ELSE COALESCE($5, last_payment_error) END, updated_at = now()
     WHERE id = $1`,
    [m.id, status, sub.next_billing_date || sub.current_period_end || null, sub.canceled_at || null, sub.status === "active" ? null : sub.failure_reason || null],
  );
  if (status !== m.status) {
    foundingCache.at = 0;
    console.log(`billing: member #${m.id} is now ${status} (EPD subscription ${sub.status})`);
  }
}

// ---------- EPD catalog: the first-month product, monthly plans, lock coupons ----------

const products = new Map(); // sku → product id
async function firstMonthProduct(cents) {
  const sku = `togethermore-founding-first-month-${cents}`;
  if (products.has(sku)) return products.get(sku);
  let id;
  try {
    const p = await epd("POST", "/products", {
      key: `tm-product-${sku}`.slice(0, 64),
      body: {
        sku, name: "TogetherMore founding member: first month", description: `The first month of a TogetherMore founding membership (${money(cents)}).`,
        pricing: { amount: cents, currency: "usd" }, requires_shipping: false,
      },
    });
    id = p.id;
  } catch (err) {
    if (err.status !== 409) throw err; // 409: we made it before (its sku is taken)
    id = (await listAll("/products", {}, 5000)).find((p) => p.sku === sku)?.id;
    if (!id) throw err;
  }
  products.set(sku, id);
  return id;
}

// Plans can only be made in EPD's portal (Subscription Templates). We use an active monthly one at the right price.
let planCache = { at: 0, list: null };
async function activePlans(fresh) {
  if (fresh || !planCache.list || Date.now() - planCache.at > 5 * 60e3) planCache = { at: Date.now(), list: await listAll("/plans", { active: true }, 500) };
  return planCache.list;
}
/** An active EPD plan that bills `cents` every month until canceled, with no setup fee, or null. */
export async function findPlan(cents, { fresh = false } = {}) {
  const list = await activePlans(fresh);
  return list.find((p) => {
    const cycle = p.billing_cycle || {};
    return Number(p.amount) === cents && String(p.currency || "usd").toLowerCase() === "usd" && p.active !== false && !Number(p.one_time_amount)
      && (cycle.interval || "month") === "month" && Number(cycle.interval_count || 1) === 1 && !(Number(p.billing_cycles) > 0);
  }) || null;
}
async function monthlyPlan(cents) {
  const plan = (await findPlan(cents)) || (await findPlan(cents, { fresh: true })); // maybe just made in the portal
  if (!plan) {
    throw httpError(409, `There's no monthly plan at ${money(cents)} in EPD. In EPD's Merchant Portal, open Subscription Templates and create one at ${money(cents)} a month, billed every month until canceled, with no setup fee. Then click Retry payment.`);
  }
  return plan;
}

// One coupon per (discount, months): "TMLOCK-50000-11" takes $500 off each of the next 11 monthly payments.
const coupons = new Set();
async function lockCoupon(amountOff, cycles) {
  const code = `TMLOCK-${amountOff}-${cycles}`;
  if (coupons.has(code)) return code;
  try {
    await epd("POST", "/coupons", {
      key: `tm-coupon-${code}`,
      body: {
        kind: "promo", name: code, description: `TogetherMore founding price: ${money(amountOff)} off each of ${cycles} monthly payments.`,
        amount: amountOff, currency: "usd", duration: "repeating", duration_in_cycles: cycles,
        product_scope: "none", plan_scope: "all", max_redemptions_per_customer: 100,
      },
    });
  } catch (err) {
    if (!isDuplicate(err)) throw err; // it exists already: we made it for an earlier member
  }
  coupons.add(code);
  return code;
}

/** How many monthly payments from `start` fall before the lock ends (start, start + 1 month, …). */
function lockedCycles(start, lockEnds) {
  let n = 0;
  while (n < 240 && addMonths(start, n) < lockEnds) n++;
  return n;
}

// ---------- helpers ----------

function publicMember(m) {
  if (!m) return null;
  const live = LIVE.includes(m.status);
  const monthly = Boolean(m.epd_subscription_id);
  return {
    status: m.status,
    email: m.email,
    name: m.name,
    linked: Boolean(m.user_id),
    live,
    started: Boolean(m.paid_at), // their membership starts when they pay
    startedAt: m.paid_at,
    firstBillAt: m.first_bill_at, // the first monthly payment, after the paid month and the free months
    nextPaymentAt: live && !m.cancel_at_period_end ? (monthly ? m.current_period_end : m.first_bill_at) : null,
    cancelAtPeriodEnd: m.cancel_at_period_end,
    endsAt: m.cancel_at_period_end ? m.current_period_end : null,
    lockEndsAt: m.lock_ends_at,
    paymentProblem: m.status === "past_due" ? m.last_payment_error || "Your last payment didn't go through." : null,
    card: m.card_last4 ? { brand: m.card_brand || "card", last4: m.card_last4 } : null,
    access: Boolean(m.access_at), // beta access given in /admin
    accessAt: m.access_at,
    terms: describe({ betaPriceCents: m.first_month_cents, lockedPriceCents: m.locked_cents, regularPriceCents: m.regular_cents, lockMonths: m.lock_months, freeMonths: m.free_months }),
  };
}

function checkoutError(res, err, stage) {
  if (err.expose) return res.status(err.status).json({ error: err.message, ...(err.fields ? { fields: err.fields } : {}) });
  if (!(err instanceof EpdError)) throw err;
  console.error(`billing: ${stage === "card" ? "saving a card" : "charging the first month"} failed: ${err.describe()}`);
  if (err.status === 429) return res.status(429).json({ error: "Too many attempts. Please wait a minute and try again." });
  if (stage === "card" && err.status >= 400 && err.status < 500 && ![401, 403].includes(err.status)) {
    const msg = "We couldn't save that card. Please check the details and try again, or use a different card.";
    return res.status(402).json({ error: msg, fields: { card: msg } });
  }
  if (stage === "card" || (err.status >= 400 && err.status < 500)) {
    return res.status(502).json({ error: "We couldn't reach our payment processor. You haven't been charged. Please try again in a minute." });
  }
  // A timeout or server error while charging: it may have gone through. Trying again finishes that payment instead
  // of charging twice (finishLostPayment), and the webhook records it either way.
  res.status(502).json({ error: "We couldn't confirm your payment. Please wait a minute and try again: if it went through, you won't be charged twice." });
}

const DECLINES = {
  insufficient_funds: "Your card was declined for insufficient funds. Please try a different card.",
  card_limit_exceeded: "Your card was declined: it's over its limit. Please try a different card.",
  expired_card: "Your card has expired. Please use a different card.",
  incorrect_cvv: "The security code (CVC) didn't match. Please check it and try again.",
  invalid_account: "That card number isn't valid. Please check it and try again.",
  blocked_card: "Your bank declined this card. Please call them, or use a different card.",
  closed_card: "This card has been closed. Please use a different card.",
  contact_bank: "Your bank declined this payment. Please call them, or use a different card.",
  transaction_not_allowed: "Your bank doesn't allow this kind of payment on this card. Please use a different card.",
  lost_stolen_card: "This card can't be used. Please use a different card.",
  fraud_suspected: "This card can't be used. Please use a different card.",
};
export const declineMessage = (code) => DECLINES[code] || "Your card was declined. Please try a different card, or call your bank.";

/** "Jane Q. Doe" → { first: "Jane Q.", last: "Doe" }; null without a last name. */
export function splitName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  return { first: parts.slice(0, -1).join(" ").slice(0, 100), last: parts[parts.length - 1].slice(0, 100) };
}

/** A phone number in E.164 (+14155551234). US numbers can be written any way; others need their + country code. */
export function normalizePhone(raw) {
  const s = String(raw || "").trim();
  const digits = s.replace(/\D/g, "");
  if (/^(\+|00)/.test(s)) {
    const d = s.startsWith("00") ? digits.slice(2) : digits;
    return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
  }
  if (digits.length === 10 && /^[2-9]/.test(digits)) return `+1${digits}`;
  if (digits.length === 11 && /^1[2-9]/.test(digits)) return `+${digits}`;
  return null;
}

// The visitor's address: the last X-Forwarded-For entry is the one Railway's proxy added (earlier ones can be made up).
function clientIp(req) {
  const xff = String(req.get("x-forwarded-for") || "").split(",").map((s) => s.trim()).filter(Boolean);
  return xff[xff.length - 1] || req.socket?.remoteAddress || "unknown";
}

// A few attempts per visitor per 15 minutes, to blunt card testing.
const attempts = new Map();
function rateLimited(key, max = 8) {
  const now = Date.now();
  const recent = (attempts.get(key) || []).filter((t) => now - t < 15 * 60e3);
  recent.push(now);
  attempts.set(key, recent);
  if (attempts.size > 5000) for (const [k, v] of attempts) if (!v.some((t) => now - t < 15 * 60e3)) attempts.delete(k);
  return recent.length > max;
}

function isDuplicate(err) {
  if (err.status === 409) return true;
  const text = [err.code, ...(err.fieldErrors || []).map((f) => `${f.code} ${f.message}`)].join(" ");
  return err.status >= 400 && err.status < 500 && /duplicate|already|exists|taken|unique/i.test(text);
}

function addMonths(date, n) {
  const d = new Date(date);
  const dayOfMonth = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  d.setUTCDate(Math.min(dayOfMonth, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d;
}
const day = (d) => new Date(d).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, expose: true, ...extra });
const describeError = (err) => (err instanceof EpdError ? err.describe() : err.message);
