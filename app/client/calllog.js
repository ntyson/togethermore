// One call's log (/admin/calls/:callId): every step in the browser and on the server, in order.
import { startAuth } from "./auth.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const callId = location.pathname.split("/").pop();
const PROBLEMS = new Set(["turn.error", "turn.timeout", "turn.empty", "turn.stalled", "turn.serverError", "face.failed", "face.closed", "face.error", "face.audioError", "mic.failed", "mic.lost", "mic.muted", "page.error", "session.warning", "vad.discarded"]);
const SAID = new Set(["turn.heard", "turn.reply"]);

// Plain-language meaning of each step, shown next to it.
const MEANING = {
  "call.start": "Call started",
  "mic.opened": "Microphone on",
  "mic.failed": "Couldn't open the microphone",
  "mic.lost": "Microphone stopped",
  "mic.muted": "The browser or system muted the microphone",
  "mic.levels": "Microphone level (last 5 s)",
  "face.session": "Asked the server for a face",
  "session.start": "Server picking a face",
  "session.ready": "Server started the face session",
  "session.warning": "Face session failed on the server",
  "face.started": "Face on screen",
  "face.failed": "Face failed to start, using voice only",
  "face.closed": "Face session closed",
  "face.error": "Face error",
  "face.audioError": "Couldn't send audio to the face",
  "face.switch": "Switched face",
  listening: "Listening for speech",
  "vad.speechStarted": "Heard sound, recording",
  "vad.utterance": "Speech ended, sending",
  "vad.discarded": "Sound too short to be speech, ignored",
  "turn.sent": "Turn sent to the server",
  "turn.start": "Server got the turn",
  "turn.heard": "Speech-to-text heard",
  "turn.empty": "Nothing usable heard",
  "turn.firstWords": "Claude started replying",
  "turn.reply": "Claude's reply",
  "turn.done": "Server finished the turn",
  "turn.received": "Browser got the whole reply",
  "turn.error": "Turn failed",
  "turn.serverError": "Server reported an error",
  "turn.timeout": "Turn timed out on the server",
  "turn.stalled": "Server went quiet, browser gave up",
  "turn.cancelled": "Turn cancelled (interrupted or face switched)",
  interrupt: "Interrupted",
  muted: "Muted",
  unmuted: "Unmuted",
  "page.hidden": "Page hidden (tab switched or screen locked)",
  "page.visible": "Page visible again",
  "page.error": "Page error",
  "call.end": "Call ended",
};

let call = null;

function details(e) {
  const { t, src, type, ...rest } = e;
  if (type === "turn.heard" || type === "turn.reply") return `<b>“${esc(rest.text || "")}”</b>${rest.ms != null ? ` · ${rest.ms} ms` : ""}`;
  return Object.entries(rest)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${esc(k)}: <b>${esc(typeof v === "object" ? JSON.stringify(v) : v)}</b>`)
    .join(" · ");
}

function asText() {
  const t0 = call.timeline[0]?.t || Date.parse(call.startedAt);
  const lines = [
    `Call ${call.id} · ${call.cloneName} · ${call.info?.lovedOne || ""} · face ${call.info?.face || "?"} · ${new Date(call.startedAt).toISOString()}`,
    `Browser: ${call.info?.userAgent || "?"}`,
    "",
  ];
  for (const e of call.timeline) {
    if (e.type === "mic.levels" && !$("showLevels").checked) continue;
    const { t, src, type, ...rest } = e;
    lines.push(`+${((t - t0) / 1000).toFixed(2)}s ${src.padEnd(7)} ${type.padEnd(18)} ${JSON.stringify(rest)}`);
  }
  return lines.join("\n");
}

function render() {
  const t0 = call.timeline[0]?.t || Date.parse(call.startedAt);
  const showLevels = $("showLevels").checked;
  const problemsOnly = $("problemsOnly").checked;
  const rows = call.timeline.filter((e) => (showLevels || e.type !== "mic.levels") && (!problemsOnly || PROBLEMS.has(e.type)));
  $("table").innerHTML = rows.length
    ? `<table><thead><tr><th>Time</th><th>Where</th><th>Step</th><th>What happened</th><th>Details</th></tr></thead><tbody>${rows
        .map(
          (e) => `<tr class="${PROBLEMS.has(e.type) ? "problem" : ""} ${SAID.has(e.type) ? "said" : ""} ${e.type === "turn.sent" ? "turnstart" : ""}">
          <td class="t">+${((e.t - t0) / 1000).toFixed(2)} s</td>
          <td><span class="src src--${e.src === "server" ? "server" : "browser"}">${esc(e.src)}</span></td>
          <td class="type">${esc(e.type)}</td>
          <td>${esc(MEANING[e.type] || "")}</td>
          <td class="data">${details(e)}</td>
        </tr>`,
        )
        .join("")}</tbody></table>`
    : `<p class="muted" style="padding:20px">Nothing to show.</p>`;
}

function summarize() {
  const tl = call.timeline;
  const levels = tl.filter((e) => e.type === "mic.levels");
  const loudest = levels.reduce((m, e) => Math.max(m, e.max || 0), 0);
  const threshold = levels.find((e) => e.threshold)?.threshold;
  const count = (type) => tl.filter((e) => e.type === type).length;
  const length = (tl.length ? tl.at(-1).t - tl[0].t : 0) / 1000;
  const tiles = [
    [new Date(call.startedAt).toLocaleString(), "Started"],
    [length < 60 ? `${Math.round(length)} s` : `${Math.floor(length / 60)} min ${Math.round(length % 60)} s`, "Length"],
    [call.info?.face || "—", "Face used"],
    [count("turn.sent"), "Turns sent"],
    [count("turn.done"), "Turns answered"],
    [count("turn.empty") + count("vad.discarded"), "Not heard / ignored"],
    [count("turn.error") + count("turn.timeout") + count("turn.stalled") + count("turn.serverError"), "Turn errors"],
    [levels.length ? `${loudest.toFixed(3)}${threshold ? ` (speech ≥ ${threshold})` : ""}` : "—", "Loudest mic level"],
  ];
  $("summary").innerHTML = tiles.map(([b, s]) => `<div class="card"><b>${esc(b)}</b><span>${esc(s)}</span></div>`).join("");
}

async function load() {
  const res = await fetch(`/api/admin/calls/${encodeURIComponent(callId)}`);
  if (!res.ok) {
    $("title").textContent = (await res.json().catch(() => ({}))).error || "Couldn't load this call.";
    return;
  }
  call = await res.json();
  document.title = `Call log: ${call.cloneName}`;
  $("title").textContent = `${call.cloneName}${call.info?.lovedOne ? ` with ${call.info.lovedOne}` : ""}`;
  $("sub").textContent = [call.ownerEmail, call.info?.userAgent, `call ${call.id}`].filter(Boolean).join(" · ");
  summarize();
  render();
}

$("showLevels").addEventListener("change", render);
$("problemsOnly").addEventListener("change", render);
$("copy").addEventListener("click", async () => {
  await navigator.clipboard.writeText(asText());
  $("copy").textContent = "Copied";
  setTimeout(() => ($("copy").textContent = "Copy as text"), 1500);
});
$("download").addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(call, null, 2)], { type: "application/json" }));
  a.download = `call-${call.id}.json`;
  a.click();
});

startAuth({ admin: true }).then(load);
