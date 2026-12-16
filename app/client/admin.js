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

$("refresh").addEventListener("click", refresh);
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
  if (tab === "users") renderUsers();
  else renderClones();
  $("foot").textContent =
    data.mode === "clerk"
      ? `Admins: ${data.adminEmails.join(", ") || "none set"} (ADMIN_EMAILS in Railway). Users can make up to ${data.maxPerUser} AI versions each. Training videos are kept 7 days.`
      : "Training videos are kept 7 days.";
}

const q = () => $("search").value.trim().toLowerCase();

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
