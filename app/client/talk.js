// Live call page. Bundled by esbuild (see package.json "build") because it uses simli-client.
import { SimliClient, LogLevel } from "simli-client";
import { Mic, VoiceDetector } from "../public/shared/recorder.js";

const id = location.pathname.split("/").pop();
const $ = (s) => document.getElementById(s);
const el = {
  stage: $("stage"), photo: $("photo"), video: $("simliVideo"), audio: $("simliAudio"), who: $("who"), faceChip: $("faceChip"),
  caption: $("caption"), controls: $("controls"), overlay: $("overlay"), title: $("title"), subtitle: $("subtitle"), start: $("start"),
  error: $("error"), status: $("status"), statusDot: $("statusDot"), level: $("level"), log: $("log"), notes: $("notes"),
  mute: $("mute"), interrupt: $("interrupt"), end: $("end"), del: $("delete"),
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const BYTES_PER_SECOND = 16000 * 2; // 16 kHz, 16-bit mono

let clone = null;
let mic = null;
let vad = null;
let simli = null;
let player = null; // voice-only playback
let history = [];
let busy = false; // a turn is being processed or spoken
let muted = false;
let playbackEndsAt = 0;
let current = null; // AbortController for the in-flight turn
let levelTimer = null;
let resumeTimer = null;

function setStatus(text, dot = "") {
  el.status.textContent = text;
  el.statusDot.className = `dot ${dot ? `dot--${dot}` : ""}`;
}
function showError(msg) {
  el.error.textContent = msg;
  el.error.hidden = false;
}
function addLog(who, text, me = false) {
  if (el.log.querySelector(".muted")) el.log.innerHTML = "";
  const p = document.createElement("p");
  if (me) p.className = "me";
  p.innerHTML = `<b>${esc(who)}</b>${esc(text)}`;
  el.log.appendChild(p);
  el.log.scrollTop = el.log.scrollHeight;
  return p;
}

// ---------- Load ----------
async function load() {
  const res = await fetch(`/api/clones/${id}`);
  if (!res.ok) {
    el.title.textContent = "AI version not found";
    return;
  }
  clone = await res.json();
  document.title = `${clone.name} — TogetherMore`;
  el.photo.src = clone.photoUrl;
  el.who.innerHTML = `<span class="dot dot--ok"></span>${esc(clone.name)}`;
  el.title.textContent = `Call ${clone.name}`;
  el.subtitle.textContent = `You're joining as ${clone.lovedOneName}. Allow the microphone when asked.`;
  el.start.hidden = false;
  const f = clone.face?.status;
  const faceText = {
    completed: ["ok", `${clone.name}'s own face`],
    pending: ["warn", `Stand-in face · ${clone.name}'s face is queued at Simli`],
    processing: ["warn", `Stand-in face · ${clone.name}'s face is being built`],
    failed: ["bad", `Stand-in face · face build failed`],
  }[f];
  if (faceText) {
    el.faceChip.hidden = false;
    el.faceChip.innerHTML = `<span class="dot dot--${faceText[0]}"></span>${esc(faceText[1])}`;
  }
  el.notes.textContent = "Voice cloned with ElevenLabs · conversation by Claude · live face by Simli. Not medical advice.";
}

// ---------- Call ----------
el.start.addEventListener("click", startCall);

async function startCall() {
  el.start.disabled = true;
  el.error.hidden = true;
  setStatus("Connecting…", "warn");
  try {
    mic = await new Mic().open();
  } catch {
    el.start.disabled = false;
    return showError("Microphone access is needed for the call. Allow it in your browser and try again.");
  }

  const session = await fetch(`/api/clones/${id}/session`, { method: "POST" }).then((r) => r.json()).catch(() => ({ mode: "voice-only" }));
  if (session.mode === "avatar") {
    try {
      simli = new SimliClient(session.session_token, el.video, el.audio, null, LogLevel.ERROR);
      simli.on("speaking", () => el.stage.classList.add("is-speaking"));
      simli.on("silent", () => el.stage.classList.remove("is-speaking"));
      simli.on("stop", () => endCall("The video session ended."));
      simli.on("error", (d) => console.warn("Simli error", d));
      await simli.start();
      el.video.hidden = false;
      el.photo.hidden = true;
    } catch (err) {
      console.warn("Avatar failed, falling back to voice only", err);
      simli = null;
      el.notes.textContent = `Live face unavailable (${err?.message || err}). Using voice only.`;
    }
  } else if (session.warning) {
    el.notes.textContent = session.warning;
  }
  if (!simli) player = new PcmPlayer();

  el.overlay.hidden = true;
  el.controls.hidden = false;

  vad = new VoiceDetector(mic, {
    onStart: () => setStatus("Listening…", "live"),
    onUtterance: (wav) => runTurn(`/api/clones/${id}/turn`, wav),
  });
  levelTimer = setInterval(() => {
    el.level.style.width = `${Math.min(100, mic.level * 900)}%`;
  }, 80);

  // The AI version says hello first.
  await runTurn(`/api/clones/${id}/greet`, null);
}

function listen() {
  if (!mic || busy) return;
  const wait = Math.max(0, playbackEndsAt - performance.now()) + 450;
  clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => {
    if (busy) return;
    vad.setEnabled(!muted);
    setStatus(muted ? "Muted" : "Your turn — go ahead and talk", muted ? "" : "ok");
  }, wait);
}

async function runTurn(url, wav) {
  busy = true;
  vad?.setEnabled(false);
  setStatus(wav ? "Thinking…" : "Connecting…", "warn");
  current = new AbortController();

  let body;
  if (wav) {
    body = new FormData();
    body.append("audio", wav, "turn.wav");
    body.append("history", JSON.stringify(history));
  }

  let userText = null;
  let reply = "";
  let replyEl = null;
  el.caption.textContent = "";
  playbackEndsAt = performance.now();

  try {
    const res = await fetch(url, { method: "POST", body, signal: current.signal });
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || `Request failed (${res.status})`);
    for await (const msg of ndjson(res.body)) {
      if (msg.type === "transcript") {
        userText = msg.text;
        if (userText) addLog(clone.lovedOneName, userText, true);
      } else if (msg.type === "text") {
        if (msg.reset) reply = "";
        reply += msg.delta;
        replyEl = replyEl || addLog(clone.name, "");
        replyEl.innerHTML = `<b>${esc(clone.name)}</b>${esc(reply)}`;
      } else if (msg.type === "sentence") {
        el.caption.textContent = msg.text;
        setStatus(`${clone.name} is talking`, "live");
      } else if (msg.type === "audio") {
        playAudio(b64ToBytes(msg.pcm));
      } else if (msg.type === "error") {
        throw new Error(msg.error);
      } else if (msg.type === "done") {
        if (!msg.empty) {
          if (userText) history.push({ role: "user", content: userText });
          if (reply.trim()) history.push({ role: "assistant", content: reply.trim() });
          history = history.slice(-40);
        }
      }
    }
  } catch (err) {
    if (err.name !== "AbortError") {
      console.error(err);
      el.notes.textContent = `Problem: ${err.message}`;
      setStatus("Something went wrong — try again", "bad");
    }
  } finally {
    current = null;
    busy = false;
    setTimeout(() => {
      if (!busy) el.caption.textContent = "";
    }, Math.max(0, playbackEndsAt - performance.now()) + 1500);
    listen();
  }
}

function playAudio(bytes) {
  const now = performance.now();
  playbackEndsAt = Math.max(playbackEndsAt, now) + (bytes.length / BYTES_PER_SECOND) * 1000;
  if (simli) simli.sendAudioData(bytes);
  else player.enqueue(bytes);
}

function stopSpeaking() {
  current?.abort();
  simli?.ClearBuffer();
  player?.clear();
  playbackEndsAt = performance.now();
  el.caption.textContent = "";
  busy = false;
  listen();
}

el.interrupt.addEventListener("click", stopSpeaking);
el.mute.addEventListener("click", () => {
  muted = !muted;
  el.mute.classList.toggle("is-off", muted);
  el.mute.setAttribute("aria-label", muted ? "Unmute microphone" : "Mute microphone");
  if (muted) {
    vad?.setEnabled(false);
    setStatus("Muted");
  } else listen();
});
el.end.addEventListener("click", () => endCall());

async function endCall(message) {
  current?.abort();
  clearInterval(levelTimer);
  clearTimeout(resumeTimer);
  vad?.destroy();
  mic?.close();
  player?.close();
  try {
    await simli?.stop();
  } catch {}
  simli = mic = vad = player = null;
  el.controls.hidden = true;
  el.overlay.hidden = false;
  el.video.hidden = true;
  el.photo.hidden = false;
  el.title.textContent = "Call ended";
  el.subtitle.textContent = message || `Call ${clone.name} again any time.`;
  el.start.textContent = "Call again";
  el.start.disabled = false;
  setStatus("Not connected");
}

el.del.addEventListener("click", async () => {
  if (!clone || !confirm(`Delete ${clone.name}'s AI version? This also deletes the cloned voice and face. It can't be undone.`)) return;
  const res = await fetch(`/api/clones/${id}`, { method: "DELETE" });
  if (res.ok) location.href = "/";
  else alert("Delete failed.");
});

// ---------- helpers ----------
async function* ndjson(stream) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) yield JSON.parse(line);
    }
  }
  if (buf.trim()) yield JSON.parse(buf);
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Plays 16 kHz PCM16 chunks back to back (used when there's no live face).
class PcmPlayer {
  constructor() {
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.next = 0;
    this.sources = new Set();
  }
  enqueue(bytes) {
    if (this.ctx.state === "suspended") this.ctx.resume();
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
    if (!samples.length) return;
    const buf = this.ctx.createBuffer(1, samples.length, 16000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < samples.length; i++) ch[i] = samples[i] / 32768;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.ctx.destination);
    const at = Math.max(this.ctx.currentTime + 0.05, this.next);
    src.start(at);
    this.next = at + buf.duration;
    this.sources.add(src);
    el.stage.classList.add("is-speaking");
    src.onended = () => {
      this.sources.delete(src);
      if (!this.sources.size) el.stage.classList.remove("is-speaking");
    };
  }
  clear() {
    for (const s of this.sources) s.stop();
    this.sources.clear();
    this.next = 0;
  }
  close() {
    this.clear();
    this.ctx.close();
  }
}

load();
