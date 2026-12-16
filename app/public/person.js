// /people/new: a short profile for a loved one (the person an AI version is for).
// /people/:id: a profile (yours or a loved one's), its Life Story, and which AI versions it's linked to.
import { startAuth } from "/build/auth.js";

const page = document.getElementById("page");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const pid = location.pathname.split("/")[2];
const params = new URLSearchParams(location.search);

const SETTINGS = ["At home on their own", "At home with family or a partner", "Assisted living", "Memory care", "Nursing home"];
const SOURCES = { onboarding: "Setup", training: "Training", call: "From a call", manual: "Added by you" };

async function api(url, opts = {}) {
  const res = await fetch(url, { headers: { "Content-Type": "application/json" }, ...opts });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || `Failed (${res.status})`), { fields: body.fields });
  return body;
}


// ---------- New loved one ----------
function lovedOneFields(p = {}) {
  return `
    <div class="grid2">
      <label class="field"><span>What do you call them? *</span><input name="callName" value="${esc(p.callName)}" placeholder="e.g. Mom, Grandpa Joe, Linda"><small class="err" data-err="callName"></small></label>
      <label class="field"><span>Their first name</span><input name="name" value="${esc(p.name)}" placeholder="e.g. Margaret"></label>
      <label class="field"><span>They are your… *</span><input name="relationship" value="${esc(p.relationship)}" placeholder="e.g. mother, husband, grandfather"><small class="err" data-err="relationship"></small></label>
      <label class="field"><span>You are their…</span><input name="youAre" value="${esc(p.youAre)}" placeholder="e.g. daughter, wife, grandson"></label>
    </div>
    <label class="field"><span>Where do they live?</span>
      <select name="setting"><option value="">Choose…</option>${SETTINGS.map((s) => `<option ${p.setting === s ? "selected" : ""}>${s}</option>`).join("")}${p.setting && !SETTINGS.includes(p.setting) ? `<option selected>${esc(p.setting)}</option>` : ""}</select></label>
    <div class="grid2">
      <label class="field"><span>Things they love to talk about</span><textarea name="loves" placeholder="Her garden, the grandkids, Frank Sinatra, the Cubs">${esc(p.loves)}</textarea></label>
      <label class="field"><span>Topics to avoid</span><textarea name="avoid" placeholder="Dad's passing, money, the house sale">${esc(p.avoid)}</textarea></label>
    </div>
    <label class="field"><span>Anything else that helps?</span><small>Hearing, best time of day, what calms them, what they get confused about.</small><textarea name="notes" placeholder="Hard of hearing in her left ear. Brightest in the mornings. Gets anxious in the evenings and asks for Dad.">${esc(p.notes)}</textarea></label>`;
}

function renderNew() {
  document.title = "Add a loved one — TogetherMore";
  page.innerHTML = `
    <div><p class="tag">Step 1</p><h1>Who is this for?</h1>
    <p class="muted">A short profile of your loved one: the person who will call your AI version. Just the basics for now. You'll add their life story over time.</p></div>
    <form class="card" id="form" style="display:grid;gap:16px" novalidate>
      ${lovedOneFields()}
      <p class="notice notice--bad" id="err" hidden></p>
      <div class="actions"><a class="btn btn--ghost" href="/">Cancel</a><button class="btn btn--brand">Save and continue →</button></div>
    </form>`;
  const form = document.getElementById("form");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    form.querySelectorAll("[data-err]").forEach((x) => (x.textContent = ""));
    try {
      const p = await api("/api/people", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(form))) });
      const clones = await api("/api/clones");
      // Next: make an AI version for them, or (if you have one) choose which of yours to link.
      location.href = params.get("then") === "create" || !clones.length ? `/create?for=${p.id}` : `/people/${p.id}?welcome=1#ai`;
    } catch (err) {
      for (const [k, v] of Object.entries(err.fields || {})) {
        const slot = form.querySelector(`[data-err="${k}"]`);
        if (slot) slot.textContent = v;
      }
      const box = document.getElementById("err");
      box.textContent = err.message;
      box.hidden = false;
    }
  });
}

// ---------- Profile ----------
let person = null;
let clones = [];

async function renderProfile() {
  try {
    [person, clones] = await Promise.all([api(`/api/people/${pid}`), api("/api/clones")]);
  } catch (err) {
    page.innerHTML = `<h1>Profile not found</h1><p class="muted">${esc(err.message)}</p><a class="btn btn--ghost" href="/">← Home</a>`;
    return;
  }
  const isSelf = person.kind === "self";
  const label = isSelf ? person.name || "You" : person.label;
  document.title = `${label} — TogetherMore`;

  const topics = person.topics.filter(([id]) => id !== "calls" || person.coverage.calls);
  const groups = topics
    .map(([id, name]) => {
      const list = person.story.filter((e) => e.topic === id);
      if (!list.length) return "";
      return `<div class="group"><h3>${esc(name)}</h3>${list
        .map(
          (e) => `<div class="entry" data-entry="${e.id}"><p>${esc(e.text)}</p><span class="src ${e.source === "call" ? "src--call" : ""}">${SOURCES[e.source] || e.source}</span>
            <button data-act="edit" title="Edit">Edit</button><button data-act="del" title="Delete">✕</button></div>`,
        )
        .join("")}</div>`;
    })
    .join("");

  const linkable = clones;
  const aiSection = isSelf
    ? `<section class="card" style="display:grid;gap:12px" id="ai"><h2>Your AI versions</h2>
        <p class="muted small">Every AI version you make speaks with this personality and these memories.</p>
        ${person.aiVersions.length ? `<div class="links">${person.aiVersions.map((a) => `<a class="link" href="/talk/${a.id}"><img src="${a.photoUrl}" alt=""><b>${esc(a.name)}</b></a>`).join("")}</div>` : `<p class="muted">None yet.</p>`}</section>`
    : `<section class="card" style="display:grid;gap:12px" id="ai"><h2>AI versions for ${esc(label)}</h2>
        ${params.get("welcome") ? `<div class="notice notice--ok">${esc(label)} is added. Choose which of your AI versions they can call, or make a new one.</div>` : ""}
        ${linkable.length ? `<p class="muted small">Which of your AI versions can ${esc(label)} call?</p><div class="links">${linkable
          .map((c) => `<label class="link"><input type="checkbox" data-link="${c.id}" ${(c.lovedOnes || []).some((p) => p.id === person.id) ? "checked" : ""}><img src="${c.photoUrl}" alt=""><b style="flex:1">${esc(c.name)}</b>${(c.lovedOnes || []).some((p) => p.id === person.id) ? `<a class="btn btn--brand btn--sm" href="/talk/${c.id}?for=${person.id}">Call</a>` : ""}</label>`)
          .join("")}</div>` : `<p class="muted">You haven't made an AI version yet.</p>`}
        <div class="actions"><a class="btn btn--ghost btn--sm" href="/create?for=${person.id}">+ Make a new AI version for ${esc(label)}</a></div></section>`;

  page.innerHTML = `
    <div class="head">
      <div><a class="muted small" href="/">← Home</a><h1>${esc(label)}</h1>
        <p class="muted">${isSelf ? "Your profile. Your personality and memories, shared by all your AI versions." : esc([person.name && person.name !== label ? person.name : "", person.relationship ? `Your ${person.relationship}` : ""].filter(Boolean).join(" · "))}</p></div>
      ${!isSelf && person.plan ? `<span class="plan">Plan: ${person.plan.status === "founding" ? "Founding member (free during the beta)" : esc(person.plan.status)}</span>` : ""}
    </div>

    <section class="card" style="display:grid;gap:14px">
      <div class="head"><h2>${isSelf ? "Your" : `${esc(label)}'s`} Life Story</h2><a class="btn btn--brand" href="/people/${person.id}/train">Start a training session →</a></div>
      <p class="muted small">${person.entries} ${person.entries === 1 ? "entry" : "entries"}. Training sessions ask you questions and file the answers here, and every call adds ${isSelf ? "what comes up about you" : `what ${esc(label)} shares`}. Pick a topic to focus on:</p>
      <div class="chips">${topics.filter(([id]) => id !== "calls" && id !== "other").map(([id, name]) => `<a class="topic ${person.coverage[id] ? "" : "topic--empty"}" href="/people/${person.id}/train?focus=${id}">${esc(name)} <b>${person.coverage[id] || ""}</b></a>`).join("")}</div>
      ${person.summary ? `<details><summary class="muted small" style="cursor:pointer">What the AI knows, in short</summary><p class="summary" style="margin-top:10px">${esc(person.summary)}</p></details>` : ""}
      ${groups || `<p class="muted">Nothing yet. A 5-minute training session is the quickest way to start.</p>`}
      <form id="add" style="display:grid;gap:10px;margin-top:6px">
        <label class="field"><span>Add something yourself</span><textarea name="text" style="min-height:80px" placeholder="${isSelf ? "Every Sunday I call Mom after church and we talk about her roses." : `${esc(label)} grew up on a farm in Iowa with four brothers.`}"></textarea></label>
        <div class="actions"><select name="topic" class="btn btn--ghost btn--sm">${topics.filter(([id]) => id !== "calls").map(([id, name]) => `<option value="${id}">${esc(name)}</option>`).join("")}</select><button class="btn btn--light btn--sm">Add</button></div>
      </form>
    </section>

    ${(person.callNotes || []).length ? `<section class="card" style="display:grid;gap:10px"><h2>Recent calls</h2>
      <p class="muted small">After each call, what was said is filed into ${isSelf ? "your Life Story and your loved one's" : `${esc(label)}'s Life Story and yours`}, and a short note helps the next call pick up where this one left off.</p>
      ${person.callNotes.map((n) => `<div class="entry"><p>${esc(n.text)}</p><span class="src src--call">${esc(new Date(n.at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }))}${isSelf && n.with ? ` · with ${esc(n.with)}` : ""}</span></div>`).join("")}</section>` : ""}

    ${aiSection}

    <section class="card" style="display:grid;gap:16px">
      <h2>Details</h2>
      <form id="details" style="display:grid;gap:16px" novalidate>
        ${isSelf ? `<label class="field"><span>Your first name</span><input name="name" value="${esc(person.name)}"></label>
          <label class="field"><span>How you talk with your loved ones</span><small>Nicknames, phrases you always say, your sense of humour, how you say goodbye.</small><textarea name="speakingStyle" placeholder="I call her 'Mama Bear'. I always end calls with 'love you to the moon'.">${esc(person.speakingStyle)}</textarea></label>` : lovedOneFields(person)}
        <div class="actions"><button class="btn btn--light btn--sm">Save details</button><span class="muted small" id="saved"></span>
          ${isSelf ? "" : `<button class="btn btn--danger btn--sm" type="button" id="delete" style="margin-left:auto">Delete ${esc(label)}</button>`}</div>
      </form>
    </section>`;

  document.getElementById("details").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api(`/api/people/${pid}`, { method: "PATCH", body: JSON.stringify(Object.fromEntries(new FormData(e.target))) });
      document.getElementById("saved").textContent = "Saved.";
    } catch (err) {
      document.getElementById("saved").textContent = err.message;
    }
  });
  document.getElementById("add").addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    if (!body.text.trim()) return;
    try {
      await api(`/api/people/${pid}/story`, { method: "POST", body: JSON.stringify(body) });
      await renderProfile();
    } catch (err) {
      alert(err.message);
    }
  });
  page.querySelectorAll("[data-entry] button").forEach((b) =>
    b.addEventListener("click", async () => {
      const row = b.closest("[data-entry]");
      const entry = person.story.find((x) => x.id === row.dataset.entry);
      if (b.dataset.act === "del") {
        if (!confirm("Delete this from the Life Story?")) return;
        await api(`/api/people/${pid}/story/${entry.id}`, { method: "DELETE" });
      } else {
        const text = prompt("Edit this entry:", entry.text);
        if (text == null || !text.trim()) return;
        await api(`/api/people/${pid}/story/${entry.id}`, { method: "PATCH", body: JSON.stringify({ text }) });
      }
      await renderProfile();
    }),
  );
  page.querySelectorAll("[data-link]").forEach((box) =>
    box.addEventListener("change", async () => {
      const c = clones.find((x) => x.id === box.dataset.link);
      const ids = new Set((c.lovedOnes || []).map((p) => p.id));
      box.checked ? ids.add(person.id) : ids.delete(person.id);
      try {
        await api(`/api/clones/${c.id}/links`, { method: "POST", body: JSON.stringify({ lovedOneIds: [...ids] }) });
        await renderProfile();
      } catch (err) {
        alert(err.message);
        box.checked = !box.checked;
      }
    }),
  );
  document.getElementById("delete")?.addEventListener("click", async () => {
    if (!confirm(`Delete ${label}'s profile and Life Story? Your AI versions are kept, they just won't be linked to ${label}. This can't be undone.`)) return;
    await api(`/api/people/${pid}`, { method: "DELETE" });
    location.href = "/";
  });
  if (location.hash === "#ai") document.getElementById("ai")?.scrollIntoView();
}

// Start once everything above is defined.
await startAuth();
if (pid === "new") renderNew();
else await renderProfile();
