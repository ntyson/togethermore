// Sign-in for every page of the demo. Bundled to /build/auth.js (see package.json "build").
//
//   import { startAuth } from "/build/auth.js";
//   const me = await startAuth();                 // sends people who aren't signed in to /sign-in
//   const me = await startAuth({ admin: true });  // admin pages
//
// With Clerk set up on the server, this loads Clerk, adds the session token to every /api request
// (fetch and XHR), and shows the account menu in #account. With the old shared password (or none),
// it just asks the server who you are.
let clerk = null;
let mode = null;

const isApi = (url) => {
  try {
    const u = new URL(url, location.href);
    return u.origin === location.origin && u.pathname.startsWith("/api/");
  } catch {
    return false;
  }
};

async function token() {
  try {
    return (await clerk?.session?.getToken()) || null;
  } catch {
    return null;
  }
}

const goSignIn = () => {
  location.href = `/sign-in?redirect=${encodeURIComponent(location.pathname + location.search)}`;
};

// Add the Clerk session token to same-site API calls, and send people to sign in if a call says so.
function patchRequests() {
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (!isApi(url)) return realFetch(input, init);
    const t = await token();
    const headers = new Headers(init.headers || (typeof input === "string" ? undefined : input.headers));
    if (t) headers.set("Authorization", `Bearer ${t}`);
    const res = await realFetch(input, { ...init, headers });
    if (res.status === 401 && !url.includes("/api/auth/")) goSignIn();
    return res;
  };
  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this._tmApi = isApi(url);
    return open.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (body) {
    if (!this._tmApi) return send.call(this, body);
    token().then((t) => {
      if (t) this.setRequestHeader("Authorization", `Bearer ${t}`);
      send.call(this, body);
    });
  };
}

// Loads Clerk (only when the server uses it). Returns the Clerk instance or null.
export async function loadClerk() {
  if (mode) return clerk;
  const cfg = await fetch("/api/auth/config", { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
  mode = cfg.mode;
  if (mode !== "clerk") return null;
  const [{ Clerk }, { ClerkUI }, { dark }] = await Promise.all([import("@clerk/clerk-js"), import("@clerk/ui/entry"), import("@clerk/ui/themes")]);
  clerk = new Clerk(cfg.publishableKey);
  const loading = clerk.load({
    ui: { ClerkUI },
    signInUrl: "/sign-in",
    signUpUrl: "/sign-up",
    appearance: {
      theme: dark,
      variables: { colorPrimary: "#8a5fd0", colorBackground: "#131317", fontFamily: "Urbanist, system-ui, sans-serif", borderRadius: "12px" },
    },
  });
  // Don't wait forever if Clerk can't be reached (startAuth then says sign-in couldn't load).
  await Promise.race([loading, new Promise((_, reject) => setTimeout(() => reject(new Error("Clerk didn't load within 20 seconds")), 20000))]);
  return clerk;
}

export async function startAuth({ admin = false } = {}) {
  try {
    await loadClerk();
  } catch (err) {
    console.error("Sign-in failed to load", err);
    showBlocked("Sign-in couldn't load. Check your connection and refresh the page.");
    return new Promise(() => {});
  }
  if (mode === "clerk") {
    if (!clerk.user) {
      goSignIn();
      return new Promise(() => {}); // the page is leaving
    }
    patchRequests();
  }
  // If the server doesn't answer, say so (with a retry) instead of leaving the page loading forever.
  let res;
  try {
    res = await fetch("/api/me", { signal: AbortSignal.timeout(30000) });
  } catch (err) {
    console.error("Couldn't reach the server", err);
    showBlocked("The server isn't answering right now. Please wait a moment and refresh the page.");
    return new Promise(() => {});
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    showBlocked(body.error || "You can't use this page.");
    return new Promise(() => {});
  }
  const me = await res.json();
  if (admin && !me.isAdmin) {
    showBlocked("This page is for TogetherMore admins only.");
    return new Promise(() => {});
  }
  renderAccount(me);
  return me;
}

function renderAccount(me) {
  const el = document.getElementById("account");
  if (!el) return;
  el.innerHTML = "";
  el.style.cssText = "display:flex;align-items:center;gap:10px";
  if (me.isAdmin && location.pathname !== "/admin") el.insertAdjacentHTML("beforeend", `<a class="btn btn--ghost btn--sm" href="/admin">Admin</a>`);
  if (location.pathname === "/admin") el.insertAdjacentHTML("beforeend", `<a class="btn btn--ghost btn--sm" href="/">My AI versions</a>`);
  if (mode === "clerk") {
    const slot = document.createElement("div");
    el.appendChild(slot);
    clerk.mountUserButton(slot, { afterSignOutUrl: "/sign-in" });
  }
}

function showBlocked(message) {
  document.body.innerHTML = `<div class="wrap" style="min-height:70vh;display:grid;place-items:center;text-align:center">
    <div style="display:grid;gap:14px;max-width:440px"><img src="/images/logo.svg" alt="TogetherMore" style="height:32px;margin:0 auto">
    <p>${message.replace(/[<>&]/g, "")}</p>
    <div><a class="btn btn--ghost" href="/">Home</a> ${mode === "clerk" && clerk?.user ? `<button class="btn btn--ghost" id="signOut">Sign out</button>` : ""}</div></div></div>`;
  document.getElementById("signOut")?.addEventListener("click", async () => {
    await clerk.signOut();
    location.href = "/sign-in";
  });
}

// Sign-in / sign-up page (/sign-in, /sign-up).
export async function mountAuthPage(node) {
  await loadClerk();
  const redirect = new URLSearchParams(location.search).get("redirect");
  const back = redirect && redirect.startsWith("/") && !redirect.startsWith("//") ? redirect : "/";
  if (mode !== "clerk") {
    location.href = back; // no sign-in on this server
    return;
  }
  if (clerk.user) {
    location.href = back;
    return;
  }
  node.innerHTML = "";
  const opts = { forceRedirectUrl: back, signUpForceRedirectUrl: back, signInForceRedirectUrl: back };
  if (location.pathname.startsWith("/sign-up")) clerk.mountSignUp(node, { ...opts, signInUrl: `/sign-in${location.search}` });
  else clerk.mountSignIn(node, { ...opts, signUpUrl: `/sign-up${location.search}` });
}
