// Sign-in on the marketing site, with the SAME Clerk application as the demo app (same CLERK_PUBLISHABLE_KEY and
// CLERK_SECRET_KEY), so a family's Clerk user id is the same on both. Admins are people whose verified email is in
// ADMIN_EMAILS, as in the demo.
//
// Modes:
//   clerk - Clerk keys are set.
//   open  - no Clerk keys, running locally: everyone is an admin (development only).
//   off   - no Clerk keys on Railway: nobody can sign in, so /admin is closed.
import { clerkMiddleware, clerkClient, getAuth } from "@clerk/express";

export const ADMIN_EMAILS = new Set(
  String(process.env.ADMIN_EMAILS || "")
    .split(/[\s,;]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);
const hasClerk = Boolean(process.env.CLERK_PUBLISHABLE_KEY && process.env.CLERK_SECRET_KEY);
const onRailway = Boolean(process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID);
export const AUTH_MODE = hasClerk ? "clerk" : onRailway ? "off" : "open";

const LOCAL_ADMIN = { id: "local-admin", email: null, emails: [], name: "Admin (local)", isAdmin: true, local: true };

function profile(u) {
  const emails = (u.emailAddresses || []).map((e) => ({
    email: String(e.emailAddress || "").toLowerCase(),
    verified: e.verification?.status === "verified",
  }));
  const primary = (u.emailAddresses || []).find((e) => e.id === u.primaryEmailAddressId)?.emailAddress?.toLowerCase() || emails[0]?.email || null;
  return {
    id: u.id,
    email: primary,
    // Only verified addresses: used for admin checks and for linking a beta payment to this account.
    emails: emails.filter((e) => e.verified).map((e) => e.email),
    name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username || primary || "User",
    isAdmin: emails.some((e) => e.verified && ADMIN_EMAILS.has(e.email)),
    banned: Boolean(u.banned),
  };
}

const userCache = new Map();
async function getUserProfile(userId) {
  const hit = userCache.get(userId);
  if (hit && Date.now() - hit.at < 60_000) return hit.user;
  const user = profile(await clerkClient.users.getUser(userId));
  userCache.set(userId, { user, at: Date.now() });
  return user;
}

const clerk = hasClerk ? clerkMiddleware() : null;

/** Sets req.user when the request carries a valid Clerk session (or in open mode), else null. Never refuses. */
export function withUser(req, res, next) {
  if (AUTH_MODE === "open") {
    req.user = LOCAL_ADMIN;
    return next();
  }
  if (!clerk) {
    req.user = null;
    return next();
  }
  clerk(req, res, async (err) => {
    req.user = null;
    if (err) return next();
    try {
      const { userId } = getAuth(req);
      if (userId) {
        const user = await getUserProfile(userId);
        if (!user.banned) req.user = user;
      }
    } catch (e) {
      console.warn("auth: couldn't read the signed-in user:", e.message);
    }
    next();
  });
}

export function requireUser(req, res, next) {
  withUser(req, res, () => {
    if (req.user) return next();
    if (AUTH_MODE === "off") return res.status(503).json({ error: "Sign-in isn't set up on this site yet." });
    res.status(401).json({ error: "Please sign in.", signIn: true });
  });
}

export function requireAdmin(req, res, next) {
  requireUser(req, res, () => {
    if (req.user.isAdmin) return next();
    res.status(403).json({ error: "This page is for TogetherMore admins only." });
  });
}

/** Which Clerk server a publishable key points at: "pk_live_" or "pk_test_" + base64("clerk.example.com$"). */
export function clerkKeyInfo(key) {
  const m = /^pk_(live|test)_([A-Za-z0-9+/=_-]+)$/.exec(String(key || "").trim());
  if (!m) return null;
  const host = Buffer.from(m[2], "base64").toString("utf8").replace(/\$$/, "");
  if (!/^[a-z0-9.-]+$/i.test(host)) return null;
  return { live: m[1] === "live", host, domain: host.startsWith("clerk.") ? host.slice(6) : null };
}
export const CLERK_KEY = hasClerk ? clerkKeyInfo(process.env.CLERK_PUBLISHABLE_KEY) : null;

/** Why sign-in can't work for this request, in words for whoever is setting it up; null if nothing is wrong. */
function keyProblem(hostname) {
  if (AUTH_MODE !== "clerk") return null;
  if (!CLERK_KEY) return "CLERK_PUBLISHABLE_KEY isn't a Clerk publishable key (it should start with pk_live_ or pk_test_). Copy it again from Clerk → API keys.";
  // A production key only works on its instance's domain and that domain's subdomains. Development keys work anywhere.
  if (!CLERK_KEY.live || !CLERK_KEY.domain) return null;
  const host = String(hostname || "").toLowerCase();
  if (host === CLERK_KEY.domain || host.endsWith("." + CLERK_KEY.domain)) return null;
  return `This site's Clerk publishable key is for ${CLERK_KEY.domain}, so sign-in can't work on ${host}. In Clerk, open the production instance → API keys, copy the current publishable and secret keys, and set them as CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY on this service (and the demo, so both use the same instance).`;
}

/** GET /api/auth/config: what the browser needs to load Clerk. */
export function authConfig(req, res) {
  const problem = keyProblem(req.hostname);
  res.json({ mode: AUTH_MODE, publishableKey: hasClerk ? process.env.CLERK_PUBLISHABLE_KEY : null, clerkHost: CLERK_KEY?.host || null, ...(problem ? { problem } : {}) });
}
