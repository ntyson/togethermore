// Home dashboard (/), bundled to /build/home.js.
//
// Fast by design:
//   1. The page's HTML already asked for /api/dashboard with the sign-in cookie (window.__dash), so the data is
//      usually on its way before this script runs.
//   2. The last dashboard this browser saw for this sign-in is drawn at once from localStorage, then replaced.
//   3. Everything comes from one request; faces still being made are re-checked every 20-60 seconds.
import { startAuth } from "./auth.js";

const CACHE_KEY = "tm.dashboard.v1";
const $main = document.getElementById("main");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------- cache (per sign-in: Clerk's __client_uat cookie changes whenever someone signs in or out) ----------
function signInKey() {
  const uat = document.cookie.split("; ").filter((c) => c.startsWith("__client_uat")).map((c) => c.split("=")[1]);
  if (!uat.length) return "local";
  if (uat.every((v) => v === "0")) return null; // signed out
  return uat.join(",");
}
function readCache() {
  try {
    const key = signInKey();
    const c = key && JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
    return c && c.key === key ? c.data : null;
  } catch {
    return null;
  }
}
function saveCache(data) {
  try {
    const key = signInKey();
    if (key) localStorage.setItem(CACHE_KEY, JSON.stringify({ key, data }));
  } catch {}
}

// ---------- wording ----------
function ago(iso) {
  if (!iso) return "";
  const t = Date.parse(iso);
  const mins = Math.round((Date.now() - t) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  const d = new Date(t);
  const today = new Date();
  const yesterday = new Date(Date.now() - 864e5);
  if (d.toDateString() === today.toDateString()) return hours === 1 ? "an hour ago" : `${hours} hours ago`;
  if (d.toDateString() === yesterday.toDateString()) return `yesterday, ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  const days = Math.round((Date.now() - t) / 864e5);
  if (days < 7) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}
const day = (iso) => new Date(iso).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
const length = (min) => (min < 1 ? "under a minute" : `${Math.round(min)} min`);
function greeting(name) {
  const h = new Date().getHours();
  const part = h < 5 ? "Good evening" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  const first = String(name || "").split(/[\s@]/)[0];
  return first && first !== "Admin" && first !== "User" ? `${part}, ${first}` : part;
}

// What each part of an AI version is doing, in plain words: [dot, text, detail].
function voiceState(c) {
  return c.voiceReady ? ["ok", "Ready", "Your cloned voice"] : ["bad", "Missing", "Make this AI version again to clone your voice"];
}
function quickFaceState(c) {
  const a = c.faces?.anam || {};
  if (a.status === "ready") return ["ok", "Ready", ""];
  if (a.status === "creating") return ["warn", "Being made", "Usually about a minute"];
  if (a.status === "failed") return ["bad", "Didn't work", a.error || ""];
  return ["", "Not available", ""];
}
function hdFaceState(c) {
  const t = c.faces?.tavus || {};
  if (t.status === "ready") return ["ok", "Ready", "Full HD"];
  if (t.status === "preview")
    return t.tuningFailed ? ["warn", "Preview only", "HD training didn't finish; the watermarked preview works"] : ["warn", "Training", "A watermarked preview works meanwhile. Full HD takes a few hours", t.progress];
  if (t.status === "training") return ["warn", "Training", "The first preview is usually ready within minutes", t.progress];
  if (t.status === "creating") return ["warn", "Starting", "Sending your video for training"];
  if (t.status === "failed") return ["bad", "Didn't work", [t.error, c.canRetryHd ? "You can retry it from the call page." : ""].filter(Boolean).map((x) => x.replace(/\.?$/, ".")).join(" ")];
  return ["", "Not available", ""];
}
const callsUse = (c) => c.available?.[0]?.label || "Voice only";
const faceReady = (c) => ["ready", "preview"].includes(c.faces?.tavus?.status) || c.faces?.anam?.status === "ready" || c.face?.status === "completed";

const topicsStarted = (p) => {
  const ids = Object.keys(p.coverage || {}).filter((t) => t !== "calls" && t !== "other");
  return [ids.filter((t) => p.coverage[t] > 0).length, ids.length];
};

// ---------- the one next step ----------
function nextStep(d) {
  const L = d.lovedOnes;
  const C = d.clones;
  const atLimit = d.me.maxAiVersions && C.length >= d.me.maxAiVersions;
  const firstCall = (() => {
    for (const p of L) for (const a of p.aiVersions) return { p, a };
    return null;
  })();
  if (!L.length)
    return { ico: "👋", eyebrow: "Next step", title: "Add the person you're doing this for", text: "A short profile of Mom, Dad, your husband or wife, a grandparent… Just the basics. It takes a minute.", primary: ["Add a loved one", "/people/new?then=create"] };
  if (!C.length)
    return atLimit
      ? null
      : { ico: "🎥", eyebrow: "Next step", title: `Make your AI version for ${L[0].label}`, text: "Record one short video of yourself: read a short script, then sit still for 30 seconds. Your voice is ready in seconds and your face in about a minute.", primary: ["Make your AI version", `/create?for=${L[0].id}`] };
  const unlinked = L.find((p) => !p.aiVersions.length);
  if (unlinked) return { ico: "🔗", eyebrow: "Almost there", title: `Choose who ${unlinked.label} can call`, text: `${unlinked.label} doesn't have an AI version to call yet. Pick one of yours, or make a new one for them.`, primary: ["Choose an AI version", `/people/${unlinked.id}#ai`] };
  if (!d.stats.calls && firstCall)
    return {
      ico: "📞", eyebrow: "Next step", title: "Try your first call", text: `Hear how your AI version sounds before ${firstCall.p.label} does. ${faceReady(C.find((c) => c.id === firstCall.a.id) || {}) ? "" : "The face is still being made, so it may start with your photo and voice."}`,
      primary: ["Start a test call", `/talk/${firstCall.a.id}?for=${firstCall.p.id}`],
    };
  // No face at all and nothing still being made: point them at the retry (calls still work with the voice).
  const stuck = C.find((c) => !faceReady(c) && !c.inProgress && c.canRetryHd);
  if (stuck)
    return { ico: "🛠️", eyebrow: "Needs attention", title: `${stuck.name}'s face didn't finish`, text: "Calls work with your photo and voice meanwhile. Open the call page and choose Retry HD face; your video is kept for 7 days.", primary: ["Open and retry", `/talk/${stuck.id}`] };
  const thinLoved = L.find((p) => p.entries < 10);
  if (d.self && d.self.entries < 10)
    return { ico: "✍️", eyebrow: "Make calls richer", title: "Tell your AI version more about you", text: "A 5-minute training session: we ask, you answer (typed or spoken). Your stories, sayings and memories make every call sound more like you.", primary: ["Start a training session", `/people/${d.self.id}/train`] };
  if (thinLoved)
    return { ico: "💬", eyebrow: "Make calls richer", title: `Tell us more about ${thinLoved.label}`, text: `The more your AI version knows about ${thinLoved.label}'s life, people and favourite things, the better it can talk with them.`, primary: [`Train ${thinLoved.label}'s story`, `/people/${thinLoved.id}/train`] };
  if (firstCall)
    return { ico: "💛", eyebrow: "All set", title: `${firstCall.p.label} can call ${firstCall.a.name} any time`, text: "Every call adds to both Life Stories, and the next one picks up where the last left off.", primary: [`Call as ${firstCall.p.label}`, `/talk/${firstCall.a.id}?for=${firstCall.p.id}`], secondary: ["Add more stories", `/people/${d.self?.id}/train`] };
  return null;
}

function steps(d) {
  const L = d.lovedOnes;
  const C = d.clones;
  const storyOk = (d.self?.entries || 0) >= 5 && L.some((p) => p.entries >= 5);
  const list = [
    [L.length > 0, "Add a loved one", L.length ? L.map((p) => p.label).join(", ") : "Who it's for"],
    [C.length > 0, "Make your AI version", C.length ? plural(C.length, "AI version") : "One short video"],
    [C.some(faceReady), "Face ready", C.some(faceReady) ? callsUse(C.find(faceReady)) : C.some((c) => c.inProgress) ? "Being made" : C.length ? "Needs attention, see below" : "Made from your video"],
    [d.stats.calls > 0, "First call", d.stats.calls ? plural(d.stats.calls, "call") : "Try it yourself"],
    [storyOk, "Start the Life Stories", storyOk ? "Started" : "5+ entries each"],
  ];
  const done = list.filter(([ok]) => ok).length;
  if (done === list.length) return "";
  const now = list.findIndex(([ok]) => !ok);
  return `<section class="card steps" aria-label="Getting set up">
    <div class="head"><h2>Getting set up</h2><span class="muted small">${done} of ${list.length} done</span></div>
    <div class="meter"><span style="width:${(done / list.length) * 100}%"></span></div>
    <ol>${list.map(([ok, title, sub], i) => `<li class="${ok ? "done" : i === now ? "now" : ""}"><i>${ok ? "✓" : i + 1}</i><b>${title}</b>${esc(sub)}</li>`).join("")}</ol>
  </section>`;
}

// ---------- pieces ----------
function storyBlock(p, label) {
  const [started, total] = topicsStarted(p);
  const gaps = (p.missing || []).slice(0, 4);
  return `<div class="story">
    <div class="top2"><span><b>${label}</b> · ${plural(p.entries, "entry", "entries")}</span><span>${started} of ${total} topics</span></div>
    <div class="meter"><span style="width:${total ? Math.round((started / total) * 100) : 0}%"></span></div>
    ${gaps.length ? `<div class="gaps">Not yet: ${gaps.map((g) => `<a href="/people/${p.id}/train?focus=${g.id}">${esc(g.label)}</a>`).join("")}</div>` : ""}
  </div>`;
}

function lovedOneCard(p, d) {
  const clones = new Map(d.clones.map((c) => [c.id, c]));
  const calls = p.aiVersions
    .map((a) => {
      const c = clones.get(a.id) || {};
      return `<div class="callrow"><img src="${a.photoUrl}" alt="" width="52" height="52" loading="lazy" decoding="async">
        <div class="grow1"><b>${esc(a.name)}</b><span class="muted small">${c.available ? `${esc(callsUse(c))}${c.inProgress ? " · HD face on its way" : ""}` : ""}</span></div>
        <a class="btn btn--brand btn--call" href="/talk/${a.id}?for=${p.id}">Call</a></div>`;
    })
    .join("");
  const atLimit = d.me.maxAiVersions && d.clones.length >= d.me.maxAiVersions;
  const none = !p.aiVersions.length
    ? `<div class="notice">${esc(p.label)} doesn't have an AI version to call yet.
        ${d.clones.length ? `<a href="/people/${p.id}#ai">Choose one of yours</a>` : atLimit ? "" : `<a href="/create?for=${p.id}">Make your AI version for ${esc(p.label)}</a>`}</div>`
    : "";
  const last = p.lastCall
    ? `<div class="last"><small>Last call ${ago(p.lastCall.at)} · ${length(p.lastCall.minutes)} with ${esc(p.lastCall.cloneName)}</small>${p.lastCall.note ? `<span>${esc(p.lastCall.note)}</span>` : ""}</div>`
    : p.aiVersions.length
      ? `<p class="muted small">No calls yet. After each call you'll see a short note here about what you talked about.</p>`
      : "";
  const sub = [p.name && p.name !== p.label ? p.name : "", p.relationship ? `Your ${p.relationship}` : "", p.calls ? plural(p.calls, "call") : ""].filter(Boolean).join(" · ");
  return `<article class="card person">
    <div class="who"><div class="initial" aria-hidden="true">${esc((p.label || "?")[0].toUpperCase())}</div><div><h3>${esc(p.label)}</h3><p class="muted small">${esc(sub)}</p></div></div>
    ${calls}${none}${last}
    ${storyBlock(p, `${esc(p.label)}'s Life Story`)}
    <div class="row"><a class="btn btn--light btn--sm" href="/people/${p.id}/train">Train ${esc(p.label)}'s story</a><a class="btn btn--ghost btn--sm" href="/people/${p.id}">Profile and settings</a></div>
  </article>`;
}

function part(label, [dot, text, detail, progress]) {
  const bar = progress != null ? ` <span class="bar" title="${Math.round(progress)}%"><span style="width:${Math.max(3, Math.min(100, progress))}%"></span></span> <em>${Math.round(progress)}%</em>` : "";
  return `<div class="part"><span>${label}</span><span class="st"><span class="dot ${dot ? `dot--${dot}` : ""}"></span><b>${text}</b>${bar}${detail ? `<em>${esc(detail)}</em>` : ""}</span></div>`;
}

function cloneCard(c) {
  const forWho = c.lovedOnes?.length ? c.lovedOnes.map((p) => p.label).join(", ") : "nobody yet";
  const target = c.lovedOnes?.[0];
  return `<article class="card clonecard">
    <img src="${c.photoUrl}" alt="" width="112" height="112" loading="lazy" decoding="async">
    <div class="head" style="align-self:start;min-width:0"><div><h3>${esc(c.name)}</h3><p class="muted small">For ${esc(forWho)} · made ${day(c.createdAt)}</p></div>
        <a class="btn btn--brand btn--call btn--sm" href="/talk/${c.id}${target ? `?for=${target.id}` : ""}">Call</a></div>
    <div class="parts">
        ${part("Voice", voiceState(c))}
        ${part("Quick face", quickFaceState(c))}
        ${part("HD face", hdFaceState(c))}
        ${part("Calls use now", ["ok", callsUse(c), ""])}
        ${part("Calls", ["", c.calls ? plural(c.calls, "call") : "None yet", c.lastCall ? `last ${ago(c.lastCall.at)}` : ""])}
        ${c.videoKeptUntil && Date.parse(c.videoKeptUntil) > Date.now() ? part("Your video", ["", `Kept until ${day(c.videoKeptUntil)}`, "So the HD face can be retried, then deleted"]) : ""}
    </div>
  </article>`;
}

function callsFeed(d) {
  if (!d.calls.length)
    return `<p class="muted small">No calls yet. Each call shows up here with a short note about what you talked about, and what was said is added to both Life Stories.</p>`;
  return `<div class="feed">${d.calls
    .slice(0, 5)
    .map(
      (c) => `<div class="item"><div class="meta">${esc(ago(c.at))} · ${length(c.minutes)} · ${plural(c.turns, "exchange")}</div>
        <b>${esc(c.lovedOne || "Someone")} called ${esc(c.cloneName)}</b>
        ${c.note ? `<p class="muted">${esc(c.note)}</p>` : `<p class="muted small">Notes appear a few minutes after a call ends.</p>`}</div>`,
    )
    .join("")}</div>`;
}

function adminNotices(d) {
  const s = d.services;
  if (!s) return "";
  const out = [];
  const missing = [!s.anthropic && "ANTHROPIC_API_KEY (conversation)", !s.eleven && "ELEVENLABS_API_KEY (voice, speech, transcription)"].filter(Boolean);
  if (missing.length) out.push(`<div class="notice notice--bad">The server is missing: ${missing.join(", ")}. Add them in Railway and redeploy.</div>`);
  if (!s.anam && !s.tavus && !s.simli) out.push(`<div class="notice">No face provider is set (ANAM_API_KEY / TAVUS_API_KEY), so calls run with a photo and voice only.</div>`);
  else if (!s.anam) out.push(`<div class="notice">ANAM_API_KEY isn't set, so there's no quick face while the HD face trains.</div>`);
  else if (!s.tavus) out.push(`<div class="notice">TAVUS_API_KEY isn't set, so AI versions only get the quick face.</div>`);
  return out.join("");
}

// ---------- the page ----------
function render(d) {
  const L = d.lovedOnes;
  const C = d.clones;
  const atLimit = d.me.maxAiVersions && C.length >= d.me.maxAiVersions;
  const step = nextStep(d);
  const working = C.filter((c) => c.inProgress);
  const summary = !L.length
    ? "Let's get you set up. It takes about 10 minutes, start to finish."
    : working.length
      ? `${working.map((c) => c.name).join(" and ")}'s face is still being made. Calls already work with your voice.`
      : d.stats.callsThisWeek
        ? `${plural(d.stats.callsThisWeek, "call")} this week, ${plural(d.stats.minutesThisWeek, "minute")} together.`
        : C.length
          ? "Everything is ready. Calls work any time, day or night."
          : "";

  $main.innerHTML = `
    <div class="greet"><div><h1>${esc(greeting(d.me.name))}</h1>${summary ? `<p class="muted">${esc(summary)}</p>` : ""}</div></div>
    ${adminNotices(d)}
    ${step ? `<section class="next" aria-label="Next step"><div class="ico" aria-hidden="true">${step.ico}</div>
      <div><div class="eyebrow">${esc(step.eyebrow)}</div><h2>${esc(step.title)}</h2><p class="muted">${esc(step.text)}</p></div>
      <div class="acts">${step.secondary ? `<a class="btn btn--ghost" href="${step.secondary[1]}">${esc(step.secondary[0])}</a>` : ""}<a class="btn btn--brand btn--lg" href="${step.primary[1]}">${esc(step.primary[0])} →</a></div></section>` : ""}
    ${steps(d)}
    ${d.stats.calls ? `<div class="stats">
      <div class="stat"><b>${d.stats.callsThisWeek}</b><span>Calls this week</span></div>
      <div class="stat"><b>${d.stats.minutesThisWeek}</b><span>Minutes together this week</span></div>
      <div class="stat"><b>${d.stats.calls}</b><span>Calls in the last 30 days</span></div>
      <div class="stat"><b>${d.stats.entries}</b><span>Life Story entries</span></div></div>` : ""}

    <div class="cols">
      <div class="col">
        <section class="block" aria-labelledby="h-loved">
          <div class="head"><h2 id="h-loved">Your loved ones</h2><a class="btn btn--ghost btn--sm" href="/people/new">+ Add a loved one</a></div>
          <p class="muted small" style="margin-top:-6px">The people who call your AI version. Calls start here.</p>
          <div class="cards">${L.length ? L.map((p) => lovedOneCard(p, d)).join("") : `<div class="card empty"><h3>No loved ones yet</h3><p class="muted small">Start with the person you're doing this for.</p><a class="btn btn--brand btn--sm" href="/people/new?then=create">Add a loved one</a></div>`}</div>
        </section>

        <section class="block" aria-labelledby="h-ai">
          <div class="head"><h2 id="h-ai">Your AI versions</h2>
            <span class="row" style="align-items:center">${d.me.maxAiVersions ? `<span class="muted small">${C.length} of ${d.me.maxAiVersions} used</span>` : ""}
            ${atLimit || !L.length ? "" : `<a class="btn btn--ghost btn--sm" href="/create${L.length === 1 ? `?for=${L[0].id}` : ""}">+ New AI version</a>`}</span></div>
          <p class="muted small" style="margin-top:-6px">Your face and voice, made from one video. Each part shows what it's doing right now.</p>
          <div class="cards">${C.length ? C.map(cloneCard).join("") : `<div class="card empty"><h3>No AI version yet</h3><p class="muted small">${L.length ? "One short video of you is all it takes." : "Add a loved one first: every AI version is made for someone."}</p>${L.length && !atLimit ? `<a class="btn btn--brand btn--sm" href="/create?for=${L[0].id}">Make your AI version</a>` : ""}</div>`}</div>
          ${atLimit ? `<p class="muted small">You've made ${C.length} of ${d.me.maxAiVersions}. To make another, delete one from its call page.</p>` : ""}
        </section>
      </div>

      <div class="col">
        <section class="card block" aria-labelledby="h-calls"><h2 id="h-calls" style="font-size:20px">Recent calls</h2>${callsFeed(d)}</section>

        ${d.self ? `<section class="card block" aria-labelledby="h-you">
          <div class="head"><h2 id="h-you" style="font-size:20px">You</h2><a class="muted small" href="/people/${d.self.id}">Profile</a></div>
          <p class="muted small">Your personality and memories. Every AI version you make speaks from this, and calls add to it.</p>
          ${storyBlock(d.self, "Your Life Story")}
          <a class="btn btn--light btn--sm" style="justify-self:start" href="/people/${d.self.id}/train">Train your story</a>
        </section>` : ""}

        <section class="card block" aria-labelledby="h-tips">
          <h2 id="h-tips" style="font-size:20px">For the best calls</h2>
          <ul class="tips">
            <li>Use a quiet room, with the screen at eye level.</li>
            <li>Talk naturally. A short pause is fine; it waits until you've finished.</li>
            <li>Tap <b>Interrupt</b> to stop it mid-sentence, or <b>Mute</b> to pause listening.</li>
            <li>If asked sincerely, your AI version says it's an AI, gently.</li>
          </ul>
        </section>
      </div>
    </div>`;
  $main.removeAttribute("aria-busy");
}

function showError(message) {
  if ($main.getAttribute("aria-busy") !== "true") return; // keep showing what we have
  $main.innerHTML = `<div class="card empty"><h3>Couldn't load your dashboard</h3><p class="muted small">${esc(message)}</p><button class="btn btn--ghost btn--sm" onclick="location.reload()">Try again</button></div>`;
}

// ---------- loading ----------
let data = null;
async function load() {
  const res = await fetch("/api/dashboard", { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `The server said ${res.status}.`);
  return res.json();
}
function show(d) {
  data = d;
  render(d);
  saveCache(d);
}

const cached = readCache();
if (cached) render(cached);
const early = (window.__dash || Promise.resolve(null)).then((d) => {
  if (d && !data) show(d);
  return d;
});

const me = await startAuth();
const first = await early;
if (!first || first.me?.id !== me.id) {
  try {
    show(await load());
  } catch (err) {
    showError(err.message);
  }
}

// Keep it current: faces being made are checked often, otherwise now and then and whenever the tab comes back.
let timer = null;
function schedule() {
  clearTimeout(timer);
  const fast = data?.clones?.some((c) => c.faces?.anam?.status === "creating" || c.faces?.tavus?.status === "creating");
  const busy = data?.clones?.some((c) => c.inProgress);
  timer = setTimeout(refresh, fast ? 10000 : busy ? 30000 : 120000);
}
async function refresh() {
  if (document.hidden) return schedule();
  try {
    show(await load());
  } catch {}
  schedule();
}
document.addEventListener("visibilitychange", () => !document.hidden && refresh());
schedule();
