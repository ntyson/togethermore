// Sign-in (Clerk), admins, and who may see which AI version.
//
// Modes, picked from the Railway variables:
//   clerk    - CLERK_PUBLISHABLE_KEY + CLERK_SECRET_KEY are set. Users sign in with Clerk. Each AI version belongs
//              to the user who made it. Admins (ADMIN_EMAILS) see and manage everything at /admin.
//   password - Clerk isn't set up but DEMO_PASSWORD is: the old shared browser password. Everyone is an admin.
//   open     - neither is set (local development only). Everyone is an admin.
import crypto from "node:crypto";
import { clerkMiddleware, clerkClient, getAuth } from "@clerk/express";

export const ADMIN_EMAILS = new Set(
  String(process.env.ADMIN_EMAILS || "")
    .split(/[\s,;]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);
const hasClerk = Boolean(process.env.CLERK_PUBLISHABLE_KEY && process.env.CLERK_SECRET_KEY);
const DEMO_PASSWORD = process.env.DEMO_PASSWORD;
export const AUTH_MODE = hasClerk ? "clerk" : DEMO_PASSWORD ? "password" : "open";
export { clerkClient };

// Paths that never need a sign-in: health check, Tavus' video download, and what the sign-in page itself needs.
const PUBLIC_PATHS = [/^\/healthz$/, /^\/media\//, /^\/api\/auth\/config$/];
const isPublic = (p) => PUBLIC_PATHS.some((r) => r.test(p));

const LOCAL_ADMIN = { id: "local-admin", email: null, name: "Admin", isAdmin: true, local: true };

// Clerk user -> the small profile the app uses. Cached briefly so each request doesn't call Clerk.
const userCache = new Map();
const USER_TTL_MS = 60 * 1000;
export function profile(u) {
  const emails = (u.emailAddresses || []).map((e) => ({ email: String(e.emailAddress || "").toLowerCase(), verified: e.verification?.status === "verified" }));
  const primary = (u.emailAddresses || []).find((e) => e.id === u.primaryEmailAddressId)?.emailAddress?.toLowerCase() || emails[0]?.email || null;
  return {
    id: u.id,
    email: primary,
    name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username || primary || "User",
    imageUrl: u.imageUrl || null,
    // Only a verified address counts, so nobody can become admin by typing an admin's email unverified.
    isAdmin: emails.some((e) => e.verified && ADMIN_EMAILS.has(e.email)),
    banned: Boolean(u.banned),
    createdAt: u.createdAt ? new Date(u.createdAt).toISOString() : null,
    lastActiveAt: u.lastActiveAt ? new Date(u.lastActiveAt).toISOString() : null,
    lastSignInAt: u.lastSignInAt ? new Date(u.lastSignInAt).toISOString() : null,
  };
}
export async function getUserProfile(userId, { fresh = false } = {}) {
  const hit = userCache.get(userId);
  if (!fresh && hit && Date.now() - hit.at < USER_TTL_MS) return hit.user;
  const user = profile(await clerkClient.users.getUser(userId));
  userCache.set(userId, { user, at: Date.now() });
  return user;
}
export const forgetUser = (userId) => userCache.delete(userId);

// Express middleware: works out req.user, and refuses /api calls from people who aren't signed in.
// Pages themselves are static; each page checks sign-in in the browser (see client/auth.js) and every
// API call checks it here, so nothing is exposed by loading a page directly.
export function authMiddleware() {
  if (AUTH_MODE === "password") return passwordGate;
  if (AUTH_MODE === "open") {
    return (req, _res, next) => {
      req.user = LOCAL_ADMIN;
      next();
    };
  }
  const clerk = clerkMiddleware();
  return (req, res, next) => {
    // Only API calls go through Clerk; static pages and the public paths don't need it.
    if (!req.path.startsWith("/api/") || isPublic(req.path)) return next();
    clerk(req, res, async (err) => {
      if (err) return next(err);
      try {
        const { userId } = getAuth(req);
        if (!userId) return res.status(401).json({ error: "Please sign in.", signIn: true });
        req.user = await getUserProfile(userId);
        if (req.user.banned) return res.status(403).json({ error: "This account has been blocked." });
        next();
      } catch (e) {
        console.error("auth failed", e);
        res.status(401).json({ error: "Please sign in again.", signIn: true });
      }
    });
  };
}

function passwordGate(req, res, next) {
  if (isPublic(req.path)) return next();
  const header = req.headers.authorization || "";
  const [scheme, encoded] = header.split(" ");
  if (scheme === "Basic" && encoded) {
    const [, pass] = Buffer.from(encoded, "base64").toString().split(/:(.*)/s);
    const a = Buffer.from(pass || "");
    const b = Buffer.from(DEMO_PASSWORD);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      req.user = LOCAL_ADMIN;
      return next();
    }
  }
  res.set("WWW-Authenticate", 'Basic realm="TogetherMore demo"').status(401).send("Password required");
}

export function requireAdmin(req, res, next) {
  if (req.user?.isAdmin) return next();
  res.status(403).json({ error: "Admins only." });
}

// Owners see their own AI versions; admins see all of them. Unowned ones (made before sign-in existed) are admin-only.
export const canAccess = (user, clone) => Boolean(user && clone && (user.isAdmin || (clone.ownerId && clone.ownerId === user.id)));
