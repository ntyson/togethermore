// Clerk in the browser for the site's account pages (welcome, sign-in, admin). Bundled into public/build/ by
// `npm run build`. Uses the same Clerk application as the demo app, so it's the same account on both.
let clerk = null;
let config = null;

export async function authConfig() {
  config ??= await fetch("/api/auth/config").then((r) => r.json());
  return config;
}

/** Loads Clerk when the server uses it. Returns the Clerk instance, or null (no sign-in on this server). */
export async function loadClerk() {
  const cfg = await authConfig();
  if (cfg.mode !== "clerk") return null;
  if (clerk) return clerk;
  const [{ Clerk }, { ClerkUI }, { dark }] = await Promise.all([import("@clerk/clerk-js"), import("@clerk/ui/entry"), import("@clerk/ui/themes")]);
  clerk = new Clerk(cfg.publishableKey);
  await clerk.load({
    ui: { ClerkUI },
    signInUrl: "/sign-in",
    signUpUrl: "/sign-up",
    appearance: {
      theme: dark,
      variables: { colorPrimary: "#8a5fd0", colorBackground: "#16131d", fontFamily: "Urbanist, system-ui, sans-serif", borderRadius: "12px" },
    },
  });
  return clerk;
}

/** fetch for this site's /api, with the Clerk session token when signed in. Resolves to { ok, status, data }. */
export async function api(path, { method = "GET", body, raw = false } = {}) {
  const headers = {};
  const token = await clerk?.session?.getToken().catch(() => null);
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (raw) return res;
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/** A same-site path from ?redirect=, or the fallback. */
export function redirectTarget(fallback = "/") {
  const r = new URLSearchParams(location.search).get("redirect");
  return r && r.startsWith("/") && !r.startsWith("//") ? r : fallback;
}

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
