// Admin dashboard (/admin). Only people whose verified email is in ADMIN_EMAILS get past startAuth.
import { startAuth } from "./auth.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ago = (iso) => {
  if (!iso) return "—";
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 60 * 24) return `${Math.floor(m / 60)} h ago`;
  const d = Math.floor(m / 1440);
  return d < 60 ? `${d} days ago` : new Date(iso).toLocaleDateString();
};
const mb = (b) => (b ? `${(b / 1e6).toFixed(b > 1e8 ? 0 : 1)} MB` : "—");

let data = null;
let tab = "clones";
let ownerFilter = null; // user id, when "View AI versions" is clicked on a user

let me = null;

$("refresh").addEventListener("click", () => (tab === "spend" ? ((spend = null), renderSpend()) : tab === "calls" ? ((callsData = null), renderCalls()) : refresh()));
$("search").addEventListener("input", () => {
  ownerFilter = null;
  render();
});
document.querySelectorAll("[data-tab]").forEach((b) =>
  b.addEventListener("click", () => {
    tab = b.dataset.tab;
    ownerFilter = null;
    render();
  }),
);

async function refresh() {
  $("refresh").disabled = true;
  try {
    const res = await fetch("/api/admin/overview");
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Failed (${res.status})`);
    data = await res.json();
    render();
  } catch (err) {
    $("table").innerHTML = `<p class="notice notice--bad" style="margin:16px">${esc(err.message)}</p>`;
  } finally {
    $("refresh").disabled = false;
  }
}

function render() {
  const t = data.totals;
  const tiles = [
    [t.users, "Users", data.mode !== "clerk"],
    [t.aiVersions, "AI versions"],
    [t.hdReady, "HD faces ready"],
    [t.hdTraining, "HD in progress"],
    [t.quickReady, "Quick faces ready"],
    [t.failed, "With a failed face"],
    [mb(t.videoBytes), "Training videos kept"],
  ];
  if (t.unassigned) tiles.push([t.unassigned, "Without an owner"]);
  if (t.bannedUsers) tiles.push([t.bannedUsers, "Blocked users"]);
  $("stats").innerHTML = tiles
    .filter(([, , hide]) => !hide)
    .map(([n, label]) => `<div class="card stat"><b>${esc(n)}</b><span>${esc(label)}</span></div>`)
    .join("");

  const notes = [];
  if (data.mode !== "clerk")
    notes.push(`Sign-in isn't set up yet (${data.mode === "password" ? "using the shared demo password" : "no sign-in"}). Add CLERK_PUBLISHABLE_KEY, CLERK_SECRET_KEY and ADMIN_EMAILS in Railway to turn on accounts.`);
  if (data.usersError) notes.push(`Couldn't load users from Clerk: ${data.usersError}`);
  $("notices").innerHTML = notes.map((n) => `<div class="notice" style="margin-bottom:12px">${esc(n)}</div>`).join("");

  document.querySelectorAll("[data-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
  document.querySelector('[data-tab="users"]').hidden = data.mode !== "clerk";
  const spending = tab === "spend";
  $("spend").hidden = !spending;
  $("table").hidden = spending;
  $("search").hidden = spending;
  $("foot").hidden = spending;
  if (spending) return renderSpend();
  if (tab === "users") renderUsers();
  else if (tab === "calls") renderCalls();
  else renderClones();
  $("foot").textContent =
    data.mode === "clerk"
      ? `Admins: ${data.adminEmails.join(", ") || "none set"} (ADMIN_EMAILS in Railway). Users can make up to ${data.maxPerUser} AI versions each. Training videos are kept 7 days.`
      : "Training videos are kept 7 days.";
}

const q = () => $("search").value.trim().toLowerCase();

// ---------- Calls: every call's log, newest first ----------
let callsData = null;
const dur = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`);
async function renderCalls() {
  if (!callsData) {
    $("table").innerHTML = `<p class="muted" style="padding:20px">Loading calls…</p>`;
    try {
      callsData = await call("/api/admin/calls");
    } catch (err) {
      $("table").innerHTML = `<p class="notice notice--bad" style="margin:16px">${esc(err.message)}</p>`;
      return;
    }
    if (tab !== "calls") return;
  }
  const term = q();
  const rows = callsData.calls.filter((c) => !term || [c.cloneName, c.ownerEmail, c.info?.lovedOne, c.id, c.cloneId].some((v) => String(v || "").toLowerCase().includes(term)));
  $("foot").textContent = `Each call's log shows what happened, step by step, in the browser and on the server. Kept ${callsData.keepDays} days. No audio is recorded; what was said is.`;
  if (!rows.length) {
    $("table").innerHTML = `<p class="muted" style="padding:20px">No calls${term ? " match" : " yet"}.</p>`;
    return;
  }
  $("table").innerHTML =
    `<table><thead><tr><th>When</th><th>AI version</th><th>Who called</th><th>Face</th><th>Length</th><th>Turns</th><th>Problems</th><th></th></tr></thead><tbody>` +
    rows
      .map(
        (c) => `<tr>
        <td>${esc(new Date(c.startedAt).toLocaleString())}<div class="muted">${esc(ago(c.startedAt))}</div></td>
        <td><b>${esc(c.cloneName)}</b>${c.ownerEmail ? `<div class="muted">${esc(c.ownerEmail)}</div>` : ""}</td>
        <td>${esc(c.info?.lovedOne || "—")}</td>
        <td>${esc(c.info?.face || "—")}</td>
        <td>${esc(dur(Date.parse(c.lastAt) - Date.parse(c.startedAt)))}</td>
        <td>${c.turns}</td>
        <td>${c.problems ? `<span class="st"><span class="dot dot--bad"></span>${c.problems}</span>` : `<span class="muted">0</span>`}</td>
        <td><a class="btn btn--ghost btn--sm" href="/admin/calls/${esc(c.id)}" target="_blank" rel="noopener">Open log</a></td>
      </tr>`,
      )
      .join("") +
    `</tbody></table>`;
}

function faceCell(f, kind) {
  if (!f || f.status === "off") return `<span class="muted">Off</span>`;
  const map =
    kind === "anam"
      ? { creating: ["warn", "Making…"], ready: ["ok", "Ready"], failed: ["bad", "Failed"] }
      : {
          creating: ["warn", "Sending…"],
          training: ["warn", `Training${f.progress ? ` ${esc(f.progress)}` : ""}`],
          preview: f.tuningFailed ? ["bad", "Preview only (HD failed)"] : ["warn", "Preview · HD training"],
          ready: ["ok", "HD ready"],
          failed: ["bad", "Failed"],
        };
  const [dot, label] = map[f.status] || ["", f.status];
  return `<span class="st" title="${esc(f.error || "")}"><span class="dot dot--${dot}"></span>${label}</span>${f.error && f.status === "failed" ? `<div class="muted" style="max-width:220px">${esc(f.error)}</div>` : ""}`;
}

function renderClones() {
  const term = q();
  const rows = data.clones
    .filter((c) => !ownerFilter || c.ownerId === ownerFilter)
    .filter((c) => !term || [c.name, c.lovedOneName, c.ownerEmail, c.ownerName, c.id].some((v) => String(v || "").toLowerCase().includes(term)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const filterNote = ownerFilter
    ? `<div class="notice" style="margin:12px">Showing AI versions of ${esc(data.users.find((u) => u.id === ownerFilter)?.email || "one user")}. <a href="#" id="clearFilter">Show all</a></div>`
    : "";
  if (!rows.length) {
    $("table").innerHTML = filterNote + `<p class="muted" style="padding:20px">No AI versions${term ? " match" : " yet"}.</p>`;
  } else {
    $("table").innerHTML =
      filterNote +
      `<table><thead><tr><th>AI version</th><th>Owner</th><th>Voice</th><th>Quick face</th><th>HD face</th><th>Training video</th><th>Created</th><th>Actions</th></tr></thead><tbody>` +
      rows
        .map((c) => {
          const v = c.video;
          const video = !v
            ? `<span class="muted">None</span>`
            : v.kept
              ? `<span class="st"><span class="dot dot--ok"></span>${mb(v.bytes)}</span><div class="muted">${v.height ? `${Math.min(v.width, v.height)}p · ` : ""}deleted ${daysLeft(c.createdAt)}</div>`
              : `<span class="muted">Deleted${v.removedAt ? ` ${ago(v.removedAt)}` : ""}</span>`;
          return `<tr data-id="${c.id}">
            <td><div class="who"><img src="${c.photoUrl}" alt="" loading="lazy"><div><b>${esc(c.name)}</b><div class="muted">for ${esc(c.lovedOneName)}</div><div class="mono">${c.id.slice(0, 8)}</div></div></div></td>
            <td>${c.ownerId ? `${esc(c.ownerName || "")}<div class="muted">${esc(c.ownerEmail || c.ownerId)}</div>` : `<span class="badge badge--none">No owner</span>`}</td>
            <td>${c.voiceId ? `<span class="st"><span class="dot dot--ok"></span>Cloned</span>` : `<span class="muted">—</span>`}</td>
            <td>${faceCell(c.faces.anam, "anam")}</td>
            <td>${faceCell(c.faces.tavus, "tavus")}</td>
            <td>${video}</td>
            <td title="${esc(c.createdAt)}">${ago(c.createdAt)}${c.consent ? `<div class="muted">consent: ${esc(c.consent.name)}</div>` : ""}</td>
            <td><div class="actions">
              <a class="btn btn--ghost" href="/talk/${c.id}" target="_blank">Open call</a>
              <button class="btn btn--ghost" data-act="selftest">Self-test</button>
              ${v?.kept ? `<button class="btn btn--ghost" data-act="video">Video</button>` : ""}
              ${c.canRetryHd ? `<button class="btn btn--ghost" data-act="retry">Retry HD</button>` : ""}
              ${data.mode === "clerk" ? `<button class="btn btn--ghost" data-act="owner">Owner</button>` : ""}
              <button class="btn btn--danger" data-act="delete">Delete</button>
            </div></td></tr>`;
        })
        .join("") +
      `</tbody></table>`;
  }
  $("clearFilter")?.addEventListener("click", (e) => {
    e.preventDefault();
    ownerFilter = null;
    render();
  });
}

const daysLeft = (createdAt) => {
  const left = Math.ceil(7 - (Date.now() - Date.parse(createdAt)) / 86400000);
  return left <= 0 ? "soon" : `in ${left} day${left === 1 ? "" : "s"}`;
};

function renderUsers() {
  const term = q();
  const rows = data.users.filter((u) => !term || [u.name, u.email, u.id].some((v) => String(v || "").toLowerCase().includes(term)));
  if (!rows.length) {
    $("table").innerHTML = `<p class="muted" style="padding:20px">No users${term ? " match" : " yet"}.</p>`;
    return;
  }
  $("table").innerHTML =
    `<table><thead><tr><th>User</th><th>Signed up</th><th>Last active</th><th>AI versions</th><th>Actions</th></tr></thead><tbody>` +
    rows
      .map((u) => {
        const self = u.id === me.id;
        return `<tr data-user="${u.id}">
          <td><div class="who">${u.imageUrl ? `<img class="round" src="${esc(u.imageUrl)}" alt="">` : ""}<div><b>${esc(u.name)}</b>${u.isAdmin ? `<span class="badge badge--admin">Admin</span>` : ""}${u.banned ? `<span class="badge badge--bad">Blocked</span>` : ""}
            <div class="muted">${esc(u.email || "")}</div></div></div></td>
          <td title="${esc(u.createdAt)}">${ago(u.createdAt)}</td>
          <td>${ago(u.lastActiveAt || u.lastSignInAt)}</td>
          <td>${u.aiVersions ? `<a href="#" data-act="view">${u.aiVersions}</a>` : "0"}</td>
          <td><div class="actions">${
            self || u.isAdmin
              ? `<span class="muted">${self ? "You" : "Admin"}</span>`
              : `${u.banned ? `<button class="btn btn--ghost" data-act="unban">Unblock</button>` : `<button class="btn btn--ghost" data-act="ban">Block</button>`}
                 <button class="btn btn--danger" data-act="deleteUser">Delete</button>`
          }</div></td></tr>`;
      })
      .join("") +
    `</tbody></table>`;
}

// ---------- Spending ----------
// Metered usage (every paid call this app makes, priced with the rates below) plus the live account
// status each provider reports. Metered costs are estimates; each provider's own invoice is the bill.
let spend = null;
let spendLoading = false;
const COLORS = { claude: "#d97757", elevenlabs: "#5b8def", anam: "#3fb68b", tavus: "#b07cf0", simli: "#e0b341" };
const usd = (x, digits) => {
  const v = Number(x) || 0;
  const d = digits ?? (v !== 0 && Math.abs(v) < 1 ? 3 : 2);
  return `$${v.toLocaleString(undefined, { minimumFractionDigits: Math.min(d, 2), maximumFractionDigits: d })}`;
};
const num = (x, d = 0) => (Number(x) || 0).toLocaleString(undefined, { maximumFractionDigits: d });
const date = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "—");

async function loadSpend(fresh = false) {
  if (spendLoading) return;
  spendLoading = true;
  try {
    const res = await fetch(`/api/admin/spend${fresh ? "?fresh=1" : ""}`);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Failed (${res.status})`);
    spend = await res.json();
  } catch (err) {
    spend = { error: err.message };
  } finally {
    spendLoading = false;
  }
  if (tab === "spend") renderSpend();
}

function renderSpend() {
  const box = $("spend");
  if (!spend) {
    box.innerHTML = `<p class="muted" style="padding:20px 0">Loading spending…</p>`;
    return loadSpend(true);
  }
  if (spend.error) {
    box.innerHTML = `<p class="notice notice--bad">${esc(spend.error)}</p>`;
    return;
  }
  const s = spend;
  const shown = s.providers.filter((p) => s.configured[p.id] || p.month > 0 || p.plan > 0);
  const monthName = new Date(s.monthStart).toLocaleDateString(undefined, { month: "long", timeZone: "UTC" });

  const tiles = [
    [usd(s.totals.today), "Today (metered)"],
    [usd(s.totals.week), "Last 7 days (metered)"],
    [usd(s.totals.month), `${monthName} so far (metered)`],
  ];
  if (s.totals.plans) tiles.push([usd(s.totals.plans + s.totals.month, 2), `${monthName} incl. ${usd(s.totals.plans, 0)} plan fees`]);
  if (s.liveCalls.length) tiles.push([s.liveCalls.length, `Face call${s.liveCalls.length === 1 ? "" : "s"} open now`]);

  box.innerHTML = `
    <div class="spend-sum">${tiles.map(([n, l]) => `<div class="card stat"><b class="money">${esc(n)}</b><span>${esc(l)}</span></div>`).join("")}</div>
    ${chart(s, shown)}
    <div class="providers">${shown.map((p) => providerCard(p, s)).join("")}</div>
    <div class="two">
      ${breakdown("By AI version", monthName, s.byClone, (r) => `<b>${esc(r.name)}</b>${r.ownerEmail ? `<div class="muted">${esc(r.ownerEmail)}</div>` : ""}`)}
      ${breakdown("By user", monthName, s.byOwner, (r) => `<b>${esc(r.name)}</b>${r.email && r.email !== r.name ? `<div class="muted">${esc(r.email)}</div>` : ""}`)}
    </div>
    ${ratesForm(s)}
    <p class="muted small" style="margin:-20px 0 50px">Metered = every paid call this app makes, counted as it happens and priced with the rates above (Claude at list price per model). It's an estimate: each provider's own invoice is the real bill. Updated ${ago(s.generatedAt)}.</p>`;
  $("ratesForm").addEventListener("submit", saveRates);
  $("ratesReset").addEventListener("click", () => {
    for (const input of $("ratesForm").querySelectorAll("input[name]")) {
      const [p, k] = input.name.split(".");
      input.value = s.defaults[p][k];
    }
  });
}

function chart(s, shown) {
  const max = Math.max(...s.days.map((d) => d.total), 0.0001);
  const ids = shown.map((p) => p.id);
  const cols = s.days
    .map((d) => {
      const title = `${date(d.day + "T12:00:00Z")}: ${usd(d.total)}${ids.filter((id) => d.byProvider[id]).map((id) => `\n${s.providers.find((p) => p.id === id).name}: ${usd(d.byProvider[id])}`).join("")}`;
      const parts = ids.map((id) => (d.byProvider[id] ? `<span style="height:${(d.byProvider[id] / max) * 100}%;background:${COLORS[id] || "#888"}"></span>` : "")).join("");
      return `<div class="chart__col" title="${esc(title)}">${parts}</div>`;
    })
    .join("");
  return `<div class="card chart">
    <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:baseline">
      <h3 style="font-size:17px">Daily spend, last 30 days <span class="muted small">(highest day ${usd(max)})</span></h3>
      <div class="legend">${shown.map((p) => `<span><i style="background:${COLORS[p.id] || "#888"}"></i>${esc(p.name)}</span>`).join("")}</div>
    </div>
    <div class="chart__bars" role="img" aria-label="Daily metered spend for the last 30 days">${cols}</div>
    <div class="chart__axis"><span>${date(s.days[0].day + "T12:00:00Z")}</span><span>Today</span></div>
  </div>`;
}

function providerCard(p, s) {
  const u = p.units;
  const rows = [];
  const live = [];
  if (p.id === "claude") {
    for (const [model, m] of Object.entries(p.models)) {
      rows.push([`${model}${m.priced ? "" : " (priced as Opus 5.5)"}`, usd(m.cost)]);
      rows.push([`&nbsp;&nbsp;tokens in / out`, `${num(m.in + m.cr + m.cw)} / ${num(m.out)}`]);
      if (m.cr) rows.push([`&nbsp;&nbsp;of which cache reads`, num(m.cr)]);
    }
    const turns = (u.turn?.count || 0) + (u.greet?.count || 0);
    if (turns) rows.push(["Replies", `${num(turns)} · ${usd(((u.turn?.cost || 0) + (u.greet?.cost || 0)) / turns, 4)} each`]);
    const a = s.live.claude;
    if (a?.needsAdminKey) live.push(`<span class="muted">To see the actual Anthropic bill here, add an Admin API key as <code>ANTHROPIC_ADMIN_KEY</code> in Railway (Claude Console → Settings → Admin keys).</span>`);
    else if (a?.error) live.push(`<span class="muted">Couldn't read the Anthropic bill: ${esc(a.error)}</span>`);
    else if (a) {
      live.push(`<div style="display:flex;justify-content:space-between"><span>Billed this month</span><b class="money" style="font-size:15px;color:#fff;letter-spacing:0;text-transform:none">${usd(a.monthUsd, 2)}</b></div>`);
      live.push(`<span class="muted">${esc(a.note)} Lags 4 to 24 hours.</span>`);
    }
  }
  if (p.id === "elevenlabs") {
    if (u.tts) rows.push([`Speech: ${num(u.tts.units)} characters`, usd(u.tts.cost)]);
    if (u.stt) rows.push([`Transcription: ${num(u.stt.units / 60, 1)} min`, usd(u.stt.cost)]);
    if (u.voice) rows.push([`Voice clones: ${num(u.voice.count)}`, usd(u.voice.cost)]);
    const a = s.live.elevenlabs;
    if (a?.error) live.push(`<span class="muted">${esc(a.error)}</span>`);
    else if (a && !a.off) {
      const pct = a.limit ? Math.min(100, (a.used / a.limit) * 100) : 0;
      live.push(`<div style="display:flex;justify-content:space-between"><span>Credits used${a.plan ? ` (${esc(a.plan)} plan)` : ""}</span><span class="money">${num(a.used)} / ${num(a.limit)}</span></div>`);
      live.push(`<div class="meter ${pct > 90 ? "bad" : pct > 75 ? "warn" : ""}"><span style="width:${pct}%"></span></div>`);
      live.push(`<span class="muted">${num(Math.max(0, a.limit - a.used))} left · resets ${date(a.resetsAt)}${a.voiceLimit ? ` · voices ${num(a.voiceSlots)} / ${num(a.voiceLimit)}` : ""}</span>`);
      if (a.nextInvoice?.amountUsd != null) live.push(`<span class="muted">Next invoice ${usd(a.nextInvoice.amountUsd, 2)}${a.nextInvoice.at ? ` on ${date(a.nextInvoice.at)}` : ""}</span>`);
      if (a.openInvoices) live.push(`<span class="notice notice--bad" style="padding:6px 10px">Unpaid ElevenLabs invoice: voice and speech may stop working.</span>`);
    }
  }
  if (p.id === "anam") {
    if (u.minutes) rows.push([`Face time: ${num(u.minutes.units, 1)} min`, usd(u.minutes.cost)]);
    if (u.avatar) rows.push([`Avatars made: ${num(u.avatar.count)}`, usd(u.avatar.cost)]);
    const a = s.live.anam;
    if (a?.error) live.push(`<span class="muted">Couldn't read Anam usage: ${esc(a.error)}</span>`);
    else if (a && !a.off) live.push(`<div style="display:flex;justify-content:space-between"><span>Anam reports this month</span><span class="money">${num(a.minutesThisMonth, 1)} min · ${num(a.sessionsThisMonth)} sessions</span></div>`);
  }
  if (p.id === "tavus") {
    if (u.minutes) rows.push([`Face time: ${num(u.minutes.units, 1)} min`, usd(u.minutes.cost)]);
    if (u.face) rows.push([`HD face trainings: ${num(u.face.count)}`, usd(u.face.cost)]);
    live.push(`<span class="muted">Tavus has no billing API. Check credits and invoices in the <a href="https://platform.tavus.io" target="_blank" rel="noopener">Tavus dashboard</a>.</span>`);
  }
  if (p.id === "simli" && u.minutes) rows.push([`Face time: ${num(u.minutes.units, 1)} min`, usd(u.minutes.cost)]);
  if (p.plan) rows.push(["Plan fee (monthly)", usd(p.plan, 2)]);
  if (!rows.length) rows.push(["No usage this month yet", ""]);
  return `<div class="card prov">
    <h3><i style="background:${COLORS[p.id] || "#888"}"></i>${esc(p.name)}<span class="muted small" style="font-weight:400">${esc(p.what || "")}</span></h3>
    <div><span class="big money">${usd(p.month)}</span> <span class="muted small">this month · ${usd(p.today)} today</span></div>
    <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
    ${live.length ? `<div class="live"><b>From the ${esc(p.name.split(" ")[0])} account</b>${live.join("")}</div>` : ""}
  </div>`;
}

function breakdown(title, monthName, rows, label) {
  const body = rows.length
    ? `<table><thead><tr><th>${title === "By user" ? "User" : "AI version"}</th><th>${monthName}</th><th>Split</th></tr></thead><tbody>${rows
        .slice(0, 50)
        .map((r) => {
          const split = Object.entries(r.byProvider)
            .filter(([, v]) => v > 0)
            .sort((a, b) => b[1] - a[1])
            .map(([p, v]) => `<span class="st" style="margin-right:10px"><i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${COLORS[p] || "#888"}"></i>${usd(v)}</span>`)
            .join("");
          return `<tr><td>${label(r)}</td><td class="money"><b>${usd(r.total)}</b></td><td class="muted">${split}</td></tr>`;
        })
        .join("")}</tbody></table>`
    : `<p class="muted" style="padding:16px">Nothing yet this month.</p>`;
  return `<div><h3 style="font-size:17px;margin-bottom:10px">${title}</h3><div class="tablewrap">${body}</div></div>`;
}

const RATE_FIELDS = [
  ["elevenlabs", "ttsPer1kChars", "ElevenLabs: speech, $ per 1,000 characters"],
  ["elevenlabs", "sttPerHour", "ElevenLabs: transcription, $ per hour"],
  ["elevenlabs", "perVoiceClone", "ElevenLabs: $ per voice clone"],
  ["elevenlabs", "planMonthly", "ElevenLabs: plan fee, $ per month"],
  ["anam", "perMinute", "Anam: $ per minute of face time"],
  ["anam", "perAvatar", "Anam: $ per avatar made"],
  ["anam", "planMonthly", "Anam: plan fee, $ per month"],
  ["tavus", "perMinute", "Tavus: $ per minute of face time"],
  ["tavus", "perFaceTraining", "Tavus: $ per HD face training"],
  ["tavus", "planMonthly", "Tavus: plan fee, $ per month"],
  ["simli", "perMinute", "Simli: $ per minute of face time"],
  ["claude", "planMonthly", "Claude: fixed monthly cost, if any"],
];

function ratesForm(s) {
  const fields = RATE_FIELDS.filter(([p]) => s.configured[p] || p === "claude" || s.providers.find((x) => x.id === p)?.month > 0);
  return `<div class="card rates">
    <h3 style="font-size:17px">Rates</h3>
    <p class="muted small">Set these to your plans' rates (the overage price per unit is the honest one to use). Changing a rate re-prices the whole history. Claude is priced from token counts at Anthropic's list prices.</p>
    <form id="ratesForm">
      ${fields.map(([p, k, label]) => `<label>${esc(label)}<input name="${p}.${k}" type="number" min="0" step="any" value="${esc(s.rates[p][k])}"></label>`).join("")}
      <div style="display:flex;gap:10px;align-items:end"><button class="btn btn--brand btn--sm">Save rates</button><button class="btn btn--ghost btn--sm" type="button" id="ratesReset">Defaults</button></div>
    </form>
  </div>`;
}

async function saveRates(e) {
  e.preventDefault();
  const body = {};
  for (const input of e.target.querySelectorAll("input[name]")) {
    const [p, k] = input.name.split(".");
    (body[p] ||= {})[k] = input.value;
  }
  await call("/api/admin/spend/rates", { method: "PUT", body: JSON.stringify(body) });
  toast("Rates saved.");
  await loadSpend();
}


// ---------- Actions ----------
$("table").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  e.preventDefault();
  const act = btn.dataset.act;
  const clone = data.clones.find((c) => c.id === btn.closest("[data-id]")?.dataset.id);
  const user = data.users.find((u) => u.id === btn.closest("[data-user]")?.dataset.user);
  btn.disabled = true;
  try {
    if (act === "selftest") await selftest(clone);
    else if (act === "video") await openVideo(clone);
    else if (act === "retry") await retryHd(clone);
    else if (act === "owner") await assignOwner(clone);
    else if (act === "delete") await deleteClone(clone);
    else if (act === "view") {
      tab = "clones";
      $("search").value = "";
      ownerFilter = user.id;
      render();
    } else if (act === "ban" || act === "unban") await setBan(user, act);
    else if (act === "deleteUser") await deleteUser(user);
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
});

async function call(url, opts = {}) {
  const res = await fetch(url, { headers: { "Content-Type": "application/json" }, ...opts });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Failed (${res.status})`);
  return body;
}

async function selftest(c) {
  const w = window.open("", "_blank");
  const res = await fetch(`/api/clones/${c.id}/selftest`);
  const text = await res.text();
  if (w) {
    w.document.title = `Self-test: ${c.name}`;
    w.document.body.style.cssText = "background:#0a0a0a;color:#fff;font:14px/1.6 ui-monospace,Menlo,monospace;padding:24px;white-space:pre-wrap";
    w.document.body.textContent = text;
  } else alert(text);
}

async function openVideo(c) {
  toast("Loading the video…");
  const res = await fetch(`/api/admin/clones/${c.id}/video`);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Video not available.");
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement("a"), { href: url, target: "_blank", rel: "noopener" });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
}

async function retryHd(c) {
  const res = await fetch(`/api/clones/${c.id}/faces/tavus/retry`, { method: "POST" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.needVideo ? "The training video is gone. Open the call page and use Retry HD face to upload it again." : body.error || "Retry failed.");
  toast("HD face retry started.");
  await refresh();
}

async function assignOwner(c) {
  const sel = $("ownerSelect");
  sel.innerHTML =
    `<option value="">No owner (admins only)</option>` +
    data.users.map((u) => `<option value="${u.id}" ${u.id === c.ownerId ? "selected" : ""}>${esc(u.name)} — ${esc(u.email || u.id)}</option>`).join("");
  $("ownerText").textContent = `Who should own ${c.name}'s AI version? The owner sees it on their home page and can call it.`;
  const choice = await ask($("ownerDialog"));
  if (choice !== "ok") return;
  await call(`/api/admin/clones/${c.id}/owner`, { method: "POST", body: JSON.stringify({ userId: sel.value || null }) });
  toast("Owner updated.");
  await refresh();
}

async function deleteClone(c) {
  if (!confirm(`Delete ${c.name}'s AI version${c.ownerEmail ? ` (owned by ${c.ownerEmail})` : ""}? This deletes the cloned voice, faces, photo and training video. It can't be undone.`)) return;
  const body = await call(`/api/clones/${c.id}`, { method: "DELETE" });
  toast(body.problems?.length ? `Deleted, with problems: ${body.problems.join("; ")}` : "Deleted.");
  await refresh();
}

async function setBan(u, act) {
  if (act === "ban" && !confirm(`Block ${u.email || u.name}? They're signed out everywhere and can't sign in again until you unblock them. Their AI versions are kept.`)) return;
  await call(`/api/admin/users/${u.id}/${act}`, { method: "POST" });
  toast(act === "ban" ? "User blocked." : "User unblocked.");
  await refresh();
}

async function deleteUser(u) {
  $("deleteUserText").textContent = `This permanently deletes ${u.email || u.name}'s account. They can sign up again later as a new user.`;
  $("deleteAssets").checked = false;
  $("deleteAssets").parentElement.hidden = !u.aiVersions;
  $("deleteAssetsLabel").textContent = `Also delete their ${u.aiVersions} AI version${u.aiVersions === 1 ? "" : "s"} (voice, faces, videos). Otherwise they're kept with no owner.`;
  if ((await ask($("deleteUserDialog"))) !== "ok") return;
  const body = await call(`/api/admin/users/${u.id}${$("deleteAssets").checked ? "?assets=delete" : ""}`, { method: "DELETE" });
  toast(body.problems?.length ? `Deleted, with problems: ${body.problems.join("; ")}` : "User deleted.");
  await refresh();
}

function ask(dialog) {
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true });
    dialog.returnValue = "";
    dialog.showModal();
  });
}

let toastTimer;
function toast(text) {
  document.querySelector(".toast")?.remove();
  const el = Object.assign(document.createElement("div"), { className: "toast", textContent: text });
  document.body.appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 4000);
}

// Start once everything above is defined.
me = await startAuth({ admin: true });
await refresh();
