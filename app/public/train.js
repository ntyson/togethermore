// Training session: Claude interviews you about yourself or your loved one. Each answer is filed into
// that person's Life Story, and the next question aims at what's still missing.
import { startAuth } from "/build/auth.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const pid = location.pathname.split("/")[2];

await startAuth();
const person = await fetch(`/api/people/${pid}`).then((r) => (r.ok ? r.json() : null));
if (!person) {
  $("title").textContent = "Profile not found";
  throw new Error("not found");
}
const isSelf = person.kind === "self";
const label = isSelf ? person.name || "you" : person.label;
document.title = `Training: ${isSelf ? "your" : `${label}'s`} story — TogetherMore`;
$("back").href = `/people/${pid}`;
$("back").textContent = `← ${isSelf ? "Your profile" : `${label}'s profile`}`;
$("title").textContent = isSelf ? "Tell your story" : `Tell ${label}'s story`;
$("intro").textContent = isSelf
  ? "Answer in as much or as little detail as you like. Everything you share is added to your Life Story, and every AI version you make can draw on it."
  : `Answer what you know about ${label}. Everything is added to ${label}'s Life Story, so calls can talk about the people, places and things they love.`;

const focus = $("focus");
for (const [id, name] of person.topics.filter(([id]) => id !== "calls" && id !== "other")) focus.insertAdjacentHTML("beforeend", `<option value="${id}">${esc(name)}</option>`);
focus.value = new URLSearchParams(location.search).get("focus") || "";

let history = [];
let addedThisSession = 0;
let entries = person.entries;
let busy = false;

function count() {
  $("count").textContent = `${entries} ${entries === 1 ? "entry" : "entries"}${addedThisSession ? ` · ${addedThisSession} added this session` : ""}`;
}
count();

function add(cls, html) {
  $("chat").insertAdjacentHTML("beforeend", `<div class="${cls}">${html}</div>`);
  window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
}

function setBusy(on, text = "") {
  busy = on;
  for (const id of ["answer", "send", "mic", "skip"]) $(id).disabled = on;
  $("status").textContent = text;
  if (!on) $("answer").focus();
}

async function step(answer) {
  if (answer != null) {
    history.push({ role: "user", content: answer });
    add("msg msg--a", esc(answer));
  }
  setBusy(true, answer == null ? "Getting the first question…" : "Filing that…");
  try {
    const res = await fetch(`/api/people/${pid}/training`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ history, focus: focus.value || undefined }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Failed (${res.status})`);
    if (body.added?.length) add("filed", body.added.map((e) => `<span>${esc(e.text)}</span>`).join(""));
    addedThisSession += body.added?.length || 0;
    entries = body.entries ?? entries;
    count();
    history.push({ role: "assistant", content: body.reply });
    add("msg msg--q", esc(body.reply));
    setBusy(false);
  } catch (err) {
    if (answer != null) history.pop(); // let them send it again
    setBusy(false, err.message);
  }
}

$("send").addEventListener("click", () => {
  const text = $("answer").value.trim();
  if (!text || busy) return;
  $("answer").value = "";
  step(text);
});
$("answer").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) $("send").click();
});
$("skip").addEventListener("click", () => !busy && step("(I'd rather skip that one. Ask me something else.)"));
focus.addEventListener("change", () => !busy && history.length && step(`(Let's talk about ${focus.selectedOptions[0].textContent.toLowerCase()} now.)`));

$("finish").addEventListener("click", async () => {
  if (addedThisSession) await fetch(`/api/people/${pid}/training/finish`, { method: "POST" }).catch(() => {});
  location.href = `/people/${pid}`;
});
addEventListener("pagehide", () => {
  if (addedThisSession) navigator.sendBeacon?.(`/api/people/${pid}/training/finish`);
});

// Speak an answer: record in the browser, transcribe on the server, put the text in the box to check.
let rec = null;
let chunks = [];
let startedAt = 0;
$("mic").addEventListener("click", async () => {
  if (rec) return rec.stop();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    rec = new MediaRecorder(stream);
    chunks = [];
    startedAt = Date.now();
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      $("mic").classList.remove("is-on");
      $("mic").textContent = "🎙 Speak";
      const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
      rec = null;
      setBusy(true, "Writing down what you said…");
      try {
        const form = new FormData();
        form.append("audio", blob, blob.type.includes("mp4") ? "answer.mp4" : "answer.webm");
        form.append("seconds", String(Math.round((Date.now() - startedAt) / 1000)));
        const res = await fetch("/api/transcribe", { method: "POST", body: form });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || "Couldn't transcribe that.");
        $("answer").value = [$("answer").value.trim(), body.text].filter(Boolean).join(" ");
        setBusy(false, body.text ? "Check it, then Send." : "Didn't catch any words. Try again?");
      } catch (err) {
        setBusy(false, err.message);
      }
    };
    rec.start();
    $("mic").classList.add("is-on");
    $("mic").textContent = "■ Stop";
    $("status").textContent = "Listening… tap Stop when you're done.";
  } catch {
    $("status").textContent = "Microphone not available. You can type instead.";
  }
});

step(null);
