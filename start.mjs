// Marketing site server (Express). Serves public/ with the settings in public/serve.json, plus:
//   /api/site                public settings for the page: prices, lock, live signup and founding member counts
//   /api/waitlist(/count)    free waitlist signups (server/waitlist.mjs)
//   /api/beta/*              paid beta: Stripe checkout, welcome page, account linking, billing portal (server/billing.mjs)
//   /api/stripe/webhook      Stripe events
//   /api/auth/config         what the browser needs to load Clerk (same Clerk app as the demo)
//   /api/admin/*             the site's admin, for ADMIN_EMAILS (server/admin.mjs), incl. giving founding members beta access
// It exits cleanly on SIGTERM so Railway doesn't mark the old deployment "crashed" on redeploy.
import fs from "node:fs";
import express from "express";
import handler from "serve-handler";
import { close as closeDb } from "./server/db.mjs";
import { getSettings, describe } from "./server/settings.mjs";
import { AUTH_MODE, CLERK_KEY, authConfig, withUser, requireUser, requireAdmin } from "./server/auth.mjs";
import { startWaitlist, handleWaitlist, handleWaitlistCount, signupCount } from "./server/waitlist.mjs";
import * as billing from "./server/billing.mjs";
import * as admin from "./server/admin.mjs";

const config = { ...JSON.parse(fs.readFileSync(new URL("./public/serve.json", import.meta.url))), public: "public" };
const port = Number(process.env.PORT) || 3000;
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true); // Railway's proxy: req.protocol is https

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Stripe needs the exact bytes it signed, so this comes before the JSON parser.
app.post("/api/stripe/webhook", express.raw({ type: "*/*", limit: "1mb" }), wrap(billing.webhook));
// The waitlist reads its own body (with its own size limit and error messages).
app.all("/api/waitlist", wrap(handleWaitlist));
app.all("/api/waitlist/count", wrap(handleWaitlistCount));

app.use("/api", express.json({ limit: "32kb" }));
app.use("/api", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

app.get("/api/auth/config", authConfig);
app.get("/api/site", wrap(async (_req, res) => {
  const s = await getSettings();
  const [count, founding] = await Promise.all([signupCount(), billing.foundingCount()]);
  const spotsFull = founding !== null && founding >= s.foundingSpots;
  res.set("Cache-Control", "public, max-age=30");
  res.json({
    prices: { regularCents: s.regularPriceCents, betaCents: s.betaPriceCents, lockedCents: s.lockedPriceCents },
    lockMonths: s.lockMonths,
    terms: describe(s),
    // foundingOpen: the page leads with the founding-member offer (pay the first month, lock in the price).
    // betaOpen: that payment can be taken now (Stripe is connected). Until then the offer says we'll email a payment link.
    foundingOpen: s.betaOpen && !spotsFull,
    betaOpen: s.betaOpen && billing.checkoutReady() && !spotsFull,
    spotsFull,
    foundingSpots: s.foundingSpots,
    foundingMembers: founding, // paid founding members (not free waitlist signups)
    showCountFrom: s.showCountFrom,
    count: count === null ? null : count + s.countBaseline, // waitlist signups
    appUrl: s.appUrl,
  });
}));

app.post("/api/beta/checkout", withUser, wrap(billing.createCheckout));
app.get("/api/beta/session", wrap(billing.checkoutResult));
app.post("/api/beta/link", requireUser, wrap(billing.linkAccount));
app.get("/api/beta/me", requireUser, wrap(billing.myMembership));
app.post("/api/beta/portal", requireUser, wrap(billing.billingPortal));

app.use("/api/admin", requireAdmin);
app.get("/api/admin/me", wrap(admin.me));
app.get("/api/admin/settings", wrap(admin.readSettings));
app.put("/api/admin/settings", wrap(admin.writeSettings));
app.get("/api/admin/summary", wrap(admin.summary));
app.get("/api/admin/waitlist", wrap(admin.waitlist));
app.get("/api/admin/members", wrap(admin.members));
app.post("/api/admin/members/:id/start", wrap(admin.start));
app.post("/api/admin/members/:id/access", wrap(admin.giveAccess));

app.use("/api", (_req, res) => res.status(404).json({ error: "Not found." }));
app.use("/api", (err, _req, res, _next) => {
  if (err.type === "entity.parse.failed" || err.type === "entity.too.large") {
    return res.status(400).json({ error: "Something went wrong. Please try again." });
  }
  console.error("api error:", err.message);
  res.status(err.status || 500).json({ error: err.status ? err.message : "Something went wrong. Please try again." });
});

// Everything else: static files, exactly as the `serve` CLI would (rewrites, headers, no directory listings).
app.use((req, res) => handler(req, res, config));

const server = app.listen(port, "0.0.0.0", () => console.log(`TogetherMore site on http://0.0.0.0:${port} (sign-in: ${AUTH_MODE}${CLERK_KEY ? `, Clerk ${CLERK_KEY.live ? "production" : "development"} instance at ${CLERK_KEY.host}` : AUTH_MODE === "clerk" ? ", CLERK_PUBLISHABLE_KEY is not a valid key" : ""})`));
startWaitlist();
const b = billing.billingStatus();
if (!b.stripe) console.log("billing: STRIPE_SECRET_KEY is not set, so the paid beta is closed (waitlist only)");
else if (!b.webhook) console.warn("billing: STRIPE_WEBHOOK_SECRET is not set; memberships update only when the welcome page loads");

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    console.log(`${signal} received: shutting down cleanly`);
    server.close(() => closeDb().finally(() => process.exit(0)));
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
