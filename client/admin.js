// /admin: the marketing site's admin. Prices, lock and free months, the page's counters, waitlist signups and founding
// members (give beta access, start a subscription that didn't start by itself).
// Signed in with Clerk (the demo's Clerk app); only verified ADMIN_EMAILS get in (checked on the server).
import { loadClerk, authConfig, api, escapeHtml } from "./account.js";

const $ = (sel, root = document) => root.querySelector(sel);
const main = $("#admin");
let clerk = null;

function blocked(message, { signOut = false } = {}) {
  main.innerHTML = `<div class="admin-blocked"><p>${escapeHtml(message)}</p>
    <p><a class="btn btn--ghost btn--sm" href="/">Home</a> ${signOut ? `<button class="btn btn--ghost btn--sm" id="signout">Sign out</button>` : ""}</p></div>`;
  $("#signout")?.addEventListener("click", async () => {
    await clerk.signOut();
    location.href = "/sign-in?redirect=/admin";
  });
}

async function start() {
  const cfg = await authConfig();
  if (cfg.mode === "off") return blocked("Sign-in isn't set up on this site yet. Add CLERK_PUBLISHABLE_KEY, CLERK_SECRET_KEY and ADMIN_EMAILS to the site service in Railway (the same values as the demo).");
  try {
    clerk = await loadClerk();
  } catch (err) {
    console.error(err);
    return blocked(err.detail || "Sign-in couldn't load. Check your connection and refresh the page.");
  }
  if (clerk && !clerk.user) {
    location.href = "/sign-in?redirect=/admin";
    return;
  }
  const me = await api("/api/admin/me");
  if (!me.ok) return blocked(me.data.error || "You can't use this page.", { signOut: Boolean(clerk) });
  if (clerk) clerk.mountUserButton($("#account"), { afterSignOutUrl: "/" });
  else $("#account").textContent = me.data.user.name;

  main.innerHTML = $("#admin-template").innerHTML;
  for (const tab of main.querySelectorAll("[data-tab]")) tab.addEventListener("click", () => openTab(tab.dataset.tab));
  openTab(location.hash.slice(1) || "overview");
}

const loaders = { overview: loadOverview, pricing: loadPricing, waitlist: () => loadTable("waitlist"), members: () => loadTable("members") };
function openTab(name) {
  if (!loaders[name]) name = "overview";
  history.replaceState(null, "", `#${name}`);
  for (const t of main.querySelectorAll("[data-tab]")) t.setAttribute("aria-selected", String(t.dataset.tab === name));
  for (const p of main.querySelectorAll("[data-panel]")) p.hidden = p.dataset.panel !== name;
  loaders[name]();
}

const money = (c) => (c == null ? "" : "$" + (c / 100).toLocaleString("en-US", { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 }));
const date = (d) => (d ? new Date(d).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : "");

async function loadOverview() {
  const panel = $('[data-panel="overview"]', main);
  const [sum, set] = await Promise.all([api("/api/admin/summary"), api("/api/admin/settings")]);
  const s = sum.data;
  const st = set.data.status || {};
  const check = (ok, yes, no) => `<li class="${ok ? "ok" : "warn"}">${ok ? "✓" : "!"} ${escapeHtml(ok ? yes : no)}</li>`;
  panel.innerHTML = `
    <div class="stats">
      <div class="stat"><span>Waitlist</span><strong>${s.database ? s.waitlist.toLocaleString() : "–"}</strong><small>${s.database ? `${s.waitlist_7d} in the last 7 days` : "no database"}</small></div>
      <div class="stat"><span>Founding members</span><strong>${s.database ? s.members.toLocaleString() : "–"}</strong><small>paid their first month</small></div>
      <div class="stat"><span>Waiting for beta access</span><strong>${s.database ? s.no_access.toLocaleString() : "–"}</strong><small>${s.no_access ? `<a href="#members" data-goto="members">give access in Members</a>` : "nobody waiting"}</small></div>
      <div class="stat"><span>Monthly revenue</span><strong>${s.database ? money(s.mrr_cents) : "–"}</strong><small>once free months end</small></div>
      ${s.not_started ? `<div class="stat"><span>Subscription not started</span><strong>${s.not_started}</strong><small><a href="#members" data-goto="members">start it in Members</a></small></div>` : ""}
      <div class="stat"><span>Open checkouts</span><strong>${s.database ? s.checkouts_open : "–"}</strong><small>started, not paid (24 h)</small></div>
    </div>
    <h3>Setup</h3>
    <ul class="checks">
      ${check(st.database, "Database connected", "No database: set DATABASE_URL on the site service (the same Postgres as the demo)")}
      ${check(st.stripe, "Stripe connected", "Stripe isn't set up: add STRIPE_SECRET_KEY. Until then there's no pay button: the page says we'll email founding members a payment link")}
      ${check(st.webhook, "Stripe webhook secret set", "Add STRIPE_WEBHOOK_SECRET, so cancellations and failed payments update here")}
    </ul>
    <p class="muted">Today's founding-member terms: ${escapeHtml(set.data.terms?.terms || "")}</p>`;
  for (const a of panel.querySelectorAll("[data-goto]")) a.addEventListener("click", (e) => { e.preventDefault(); openTab("members"); });
}

const PRICE_FIELDS = [
  ["betaPriceCents", "First month (paid when they become a founding member)"],
  ["lockedPriceCents", "Locked monthly price"],
  ["regularPriceCents", "Regular monthly price (after the lock)"],
];

async function loadPricing() {
  const panel = $('[data-panel="pricing"]', main);
  const { data } = await api("/api/admin/settings");
  const s = data.settings;
  panel.innerHTML = `
    <form class="settings" novalidate>
      <fieldset>
        <legend>Founding-member pricing</legend>
        ${PRICE_FIELDS.map(([k, label]) => `<label>${label}<span class="money"><span>$</span><input name="${k}" inputmode="decimal" value="${s[k] / 100}"></span><em data-err="${k}"></em></label>`).join("")}
        <label>Free months after the first month<input name="freeMonths" inputmode="numeric" value="${s.freeMonths}"><small>Their next payment is this many months after the first month ends. 0 for none.</small><em data-err="freeMonths"></em></label>
        <label>Paid months at the locked price (including the first)<input name="lockMonths" inputmode="numeric" value="${s.lockMonths}"><small>Free months come on top. 0 means locked for as long as they stay a member.</small><em data-err="lockMonths"></em></label>
        <label class="toggle"><input type="checkbox" name="betaOpen" ${s.betaOpen ? "checked" : ""}> Founding-member offer open<small>On: every button on the page leads with it. Off: the page offers the waitlist only.</small></label>
        <p class="preview" data-preview></p>
        <p class="muted">Changes apply to new members only. Each member keeps the terms they paid for.</p>
      </fieldset>
      <fieldset>
        <legend>Page</legend>
        <label>Founding spots<input name="foundingSpots" inputmode="numeric" value="${s.foundingSpots}"><em data-err="foundingSpots"></em></label>
        <label>Show the live signup count from<input name="showCountFrom" inputmode="numeric" value="${s.showCountFrom}"><small>Hidden below this number.</small><em data-err="showCountFrom"></em></label>
        <label>Signups before the database<input name="countBaseline" inputmode="numeric" value="${s.countBaseline}"><small>Real signups from the old waitlist, added to the count. Never a made-up number.</small><em data-err="countBaseline"></em></label>
        <label>Demo app address (where members set up their companion)<input name="appUrl" value="${escapeHtml(s.appUrl)}"><em data-err="appUrl"></em></label>
      </fieldset>
      <div class="settings__actions"><button class="btn btn--brand" type="submit">Save changes</button><span data-saved></span></div>
    </form>`;
  const form = $("form", panel);
  const preview = () => { $("[data-preview]", form).textContent = "Customers see: " + terms(read(form)); };
  form.addEventListener("input", preview);
  preview();
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    for (const el of form.querySelectorAll("[data-err]")) el.textContent = "";
    $("[data-saved]", form).textContent = "Saving…";
    const { ok, data: out } = await api("/api/admin/settings", { method: "PUT", body: read(form) });
    if (!ok) {
      $("[data-saved]", form).textContent = out.error || "Couldn't save.";
      for (const [k, msg] of Object.entries(out.fields || {})) { const el = $(`[data-err="${k}"]`, form); if (el) el.textContent = msg; }
      return;
    }
    $("[data-saved]", form).textContent = "Saved. The page shows the new prices within a minute.";
  });
}

function read(form) {
  const v = (n) => form.elements[n].value.trim();
  const cents = (n) => (v(n) === "" ? null : Math.round(Number(v(n).replace(/[$,\s]/g, "")) * 100));
  const int = (n) => (v(n) === "" ? null : Number(v(n).replace(/[,\s]/g, "")));
  return {
    betaPriceCents: cents("betaPriceCents"), lockedPriceCents: cents("lockedPriceCents"), regularPriceCents: cents("regularPriceCents"),
    lockMonths: int("lockMonths"), freeMonths: int("freeMonths"), betaOpen: form.elements.betaOpen.checked,
    foundingSpots: int("foundingSpots"), showCountFrom: int("showCountFrom"), countBaseline: int("countBaseline"), appUrl: v("appUrl"),
  };
}

// Mirrors describe() in server/settings.mjs, for the live preview.
function terms(s) {
  if (![s.betaPriceCents, s.lockedPriceCents, s.regularPriceCents, s.lockMonths, s.freeMonths].every(Number.isFinite)) return "…";
  const [first, locked, regular] = [money(s.betaPriceCents), money(s.lockedPriceCents), money(s.regularPriceCents)];
  const months = (n) => `${n} ${n === 1 ? "month" : "months"}`;
  const start = s.freeMonths ? `${first} today covers your first month, and founding members get ${months(s.freeMonths)} free on top.` : `${first} today covers your first month.`;
  const nextIn = s.freeMonths ? `in ${1 + s.freeMonths} months` : "in a month";
  const rest = s.lockMonths - 1;
  const then = s.lockMonths === 0 ? `: ${locked} a month for as long as you stay a member`
    : rest > 0 ? `: ${locked} a month for ${months(rest)}, then ${regular} a month` : `, at ${regular} a month`;
  return `${start} Your membership starts today. Your next payment is ${nextIn}${then}. Cancel any time.`;
}

const STATUS = {
  awaiting_activation: "paid, subscription not started", activating: "starting…", trialing: "member (paid or free months)",
  active: "active", past_due: "payment failed", unpaid: "unpaid", canceled: "canceled", refunded: "refunded", paused: "paused",
};
const LIVE = ["awaiting_activation", "activating", "trialing", "active", "past_due"]; // as in server/billing.mjs
const statusLabel = (v, r) => (STATUS[v] || v) + (r.cancel_at_period_end ? " (ending)" : "");

const TABLES = {
  waitlist: {
    cols: [["created_at", "Joined", date], ["name", "Name"], ["email", "Email"], ["care_name", "For"], ["care_age", "Age"], ["help", "Help"], ["status", "Status"], ["source", "Button"], ["utm_source", "utm_source"], ["utm_campaign", "utm_campaign"]],
  },
  members: {
    cols: [["paid_at", "Paid", date], ["name", "Name"], ["email", "Email"], ["status", "Status", statusLabel], ["locked_cents", "Price", money],
      ["access_at", "Beta access", (v, r) => (v ? escapeHtml(date(v)) : LIVE.includes(r.status) ? `<button class="btn btn--brand btn--sm" data-access="${escapeHtml(r.id)}">Give access</button>` : ""), true],
      ["first_bill_at", "Next payment", (v, r) => (r.status === "awaiting_activation" ? `<button class="btn btn--ghost btn--sm" data-start="${escapeHtml(r.id)}">Start subscription</button>` : escapeHtml(v && (!r.current_period_end || new Date(v) >= new Date(r.current_period_end)) ? date(v) : date(r.current_period_end))), true],
      ["free_months", "Free months"],
      ["lock_ends_at", "Lock ends", (v, r) => (v ? date(v) : r.lock_months === 0 ? "never" : "")],
      ["user_id", "Account", (v) => (v ? "linked" : "not yet")]],
  },
};

async function loadTable(name) {
  const panel = $(`[data-panel="${name}"]`, main);
  panel.innerHTML = `<p class="muted">Loading…</p>`;
  const { ok, data } = await api(`/api/admin/${name}`);
  if (!ok) { panel.innerHTML = `<p class="muted">${escapeHtml(data.error || "Couldn't load.")}</p>`; return; }
  const { cols } = TABLES[name];
  panel.innerHTML = `
    <div class="table-head"><span>${data.rows.length.toLocaleString()} ${data.rows.length === 1 ? "row" : "rows"}${data.rows.length >= 200 ? " (newest 200)" : ""}</span>
      <button class="btn btn--ghost btn--sm" data-csv>Download CSV</button></div>
    <div class="table-wrap"><table><thead><tr>${cols.map((c) => `<th>${c[1]}</th>`).join("")}</tr></thead>
    <tbody>${data.rows.map((r) => `<tr>${cols.map(([k, , f, html]) => `<td>${html ? f(r[k], r) : escapeHtml(f ? f(r[k], r) : r[k] ?? "")}</td>`).join("")}</tr>`).join("") || `<tr><td colspan="${cols.length}" class="muted">Nobody yet.</td></tr>`}</tbody></table></div>
    <p class="muted table-note" data-note role="status"></p>`;
  // Give beta access (founding members get in first), or start a subscription that didn't start by itself after paying.
  const action = (attr, { confirmText, busy, idle, path, done }) => {
    for (const btn of panel.querySelectorAll(`[${attr}]`)) {
      btn.addEventListener("click", async () => {
        const r = data.rows.find((x) => String(x.id) === btn.getAttribute(attr));
        if (!confirm(confirmText(r))) return;
        btn.disabled = true;
        btn.textContent = busy;
        const res = await api(`/api/admin/members/${encodeURIComponent(r.id)}/${path}`, { method: "POST" });
        if (!res.ok) {
          btn.disabled = false;
          btn.textContent = idle;
          $("[data-note]", panel).textContent = res.data.error || "That didn't work. Please try again.";
          return;
        }
        await loadTable(name);
        $("[data-note]", panel).textContent = done(r);
      });
    }
  };
  action("data-access", {
    confirmText: (r) => `Mark ${r.name || r.email} as given beta access?\n\nTheir welcome page will show the link to set up their companion. Email them too, so they know.`,
    busy: "Saving…", idle: "Give access", path: "access",
    done: (r) => `${r.name || r.email} has beta access. Their welcome page now shows the setup link.`,
  });
  action("data-start", {
    confirmText: (r) => `Start ${r.name || r.email}'s subscription?\n\nIt normally starts by itself right after they pay. Their next payment will be ${1 + (r.free_months || 0)} months after they paid.`,
    busy: "Starting…", idle: "Start subscription", path: "start",
    done: (r) => `${r.name || r.email}'s subscription has started.`,
  });
  $("[data-csv]", panel).addEventListener("click", async () => {
    const res = await api(`/api/admin/${name}?format=csv`, { raw: true });
    if (!res.ok) return;
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: (res.headers.get("Content-Disposition") || "").match(/filename="([^"]+)"/)?.[1] || `${name}.csv` });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}

start().catch((err) => {
  console.error(err);
  blocked("Something went wrong loading the admin. Please refresh.");
});
