// Live call page. Bundled by esbuild (see package.json "build") because it uses the face SDKs.
//
// The conversation pipeline is the same for every face: the browser detects when the loved one
// speaks, the server transcribes it, Claude replies, and ElevenLabs speaks it in the cloned voice.
// Only the "renderer" that turns that audio into a talking face changes:
//   tavus  - HD Phoenix-4.5 face. The server streams the audio into the Tavus room; we just watch it.
//   anam   - Quick Cara-4 face. We feed the audio to the Anam SDK (audio passthrough).
//   simli  - Legacy Trinity face. We feed the audio to the Simli SDK.
//   voice  - No face: the photo plus WebAudio playback.
import { SimliClient, LogLevel } from "simli-client";
import { createClient as createAnamClient, AnamEvent } from "@anam-ai/js-sdk";
import Daily from "@daily-co/daily-js";
import { Mic, VoiceDetector } from "../public/shared/recorder.js";
import { inspectVideoFile } from "../public/shared/video.js";
// The neural voice detector (and its WebAssembly runtime) loads in the background as soon as the page opens.
const voiceModule = import("./vad.js").then((m) => (m.preloadVoiceModel().catch(() => {}), m));
voiceModule.catch(() => {});
import { startAuth } from "./auth.js";

const id = location.pathname.split("/").pop();
const $ = (s) => document.getElementById(s);
const el = {
  stage: $("stage"), photo: $("photo"), video: $("faceVideo"), audio: $("faceAudio"), who: $("who"), faceChip: $("faceChip"),
  caption: $("caption"), controls: $("controls"), overlay: $("overlay"), title: $("title"), subtitle: $("subtitle"), start: $("start"),
  error: $("error"), status: $("status"), statusDot: $("statusDot"), level: $("level"), log: $("log"), notes: $("notes"),
  mute: $("mute"), interrupt: $("interrupt"), end: $("end"), del: $("delete"), faceSelect: $("faceSelect"), progress: $("progress"),
  faceToggle: $("faceToggle"),
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const BYTES_PER_SECOND = 16000 * 2; // 16 kHz, 16-bit mono

let clone = null;
let mic = null;
let vad = null;
let face = null; // the active renderer
let inCall = false;
let history = [];
let lovedOne = null; // which loved one is on this call (an AI version can be for several)
const wantedLovedOne = new URLSearchParams(location.search).get("for");
let busy = false; // a turn is being processed or spoken
let muted = false;
let playbackEndsAt = 0;
let pending = null; // the turn being answered: { turnId, wav, speaking, continued, userEl }
let carry = null; // what they said before a pause, when they kept talking (sent with the rest)
let current = null; // AbortController for the in-flight turn
let levelTimer = null;
let resumeTimer = null;
let pollTimer = null;
let switching = null; // the face kind being switched to mid-call

// ---------- Call log ----------
// Everything that happens on a call is recorded (in batches) for diagnosing problems: admins read it at
// /admin → Calls. The server adds its side of each turn under the same call id. No audio is recorded.
let callId = null;
let callStartedAt = 0;
let logQueue = [];
let logTimer = null;
function note(type, data = {}) {
  if (!callId) return;
  logQueue.push({ t: Date.now(), type, ...data });
  if (!logTimer) logTimer = setTimeout(flushLog, 3000);
}
function flushLog() {
  clearTimeout(logTimer);
  logTimer = null;
  while (callId && logQueue.length) {
    const events = logQueue.splice(0, 100);
    const meta = { face: face?.kind || el.faceSelect.value || null, lovedOneId: lovedOne?.id || null, lovedOneLabel: lovedOne?.label || null, userAgent: navigator.userAgent };
    fetch(`/api/clones/${id}/call-log`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ callId, meta, events }), keepalive: true }).catch(() => {});
  }
}
const errText = (err) => String(err?.message || err || "unknown error").slice(0, 500);
addEventListener("error", (e) => note("page.error", { error: errText(e.error || e.message), where: `${e.filename || ""}:${e.lineno || ""}` }));
addEventListener("unhandledrejection", (e) => note("page.error", { error: errText(e.reason), where: "promise" }));
document.addEventListener("visibilitychange", () => note(document.hidden ? "page.hidden" : "page.visible"));

// Every 5 seconds: how loud the mic was and what the voice detector was doing. Shows at a glance
// whether speech is reaching the page at all, and whether it's loud enough to count as speech.
let levelStats = null;
function trackLevels() {
  levelStats = { max: 0, sum: 0, frames: 0, loudMs: 0 };
  const off = mic.onFrame((f, rms) => {
    levelStats.max = Math.max(levelStats.max, rms);
    levelStats.sum += rms;
    levelStats.frames++;
    if (vad?.engine === "energy" && rms > vad.threshold) levelStats.loudMs += (f.length / mic.sampleRate) * 1000;
  });
  const timer = setInterval(() => {
    const st = levelStats;
    levelStats = { max: 0, sum: 0, frames: 0, loudMs: 0 };
    note("mic.levels", {
      max: +st.max.toFixed(4), avg: st.frames ? +(st.sum / st.frames).toFixed(4) : 0, loudMs: Math.round(st.loudMs),
      threshold: vad?.engine === "energy" ? vad.threshold : undefined, listening: Boolean(vad?.enabled), busy, muted, audioContext: mic.ctx?.state,
      ...(vad?.takeStats?.() || {}),
    });
  }, 5000);
  return () => (off(), clearInterval(timer));
}
let stopLevels = null;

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
function speaking(on) {
  el.stage.classList.toggle("is-speaking", on);
}
function showVideo(on) {
  el.video.hidden = !on;
  el.photo.hidden = on;
}

// ---------- Renderers ----------
class VoiceRenderer {
  kind = "voice";
  async start() {
    this.player = new PcmPlayer();
  }
  audio(bytes) {
    this.player.enqueue(bytes);
  }
  endTurn() {}
  interrupt() {
    this.player.clear();
  }
  async stop() {
    this.player?.close();
  }
}

class SimliRenderer {
  kind = "simli";
  async start(session) {
    this.client = new SimliClient(session.session_token, el.video, el.audio, null, LogLevel.ERROR);
    this.client.on("speaking", () => speaking(true));
    this.client.on("silent", () => speaking(false));
    this.client.on("stop", () => {
      note("face.closed", { kind: "simli" });
      if (inCall && !this.stopping) endCall("The video session ended.");
    });
    this.client.on("error", (d) => (console.warn("Simli error", d), note("face.error", { kind: "simli", error: errText(d) })));
    await this.client.start();
    showVideo(true);
  }
  audio(bytes) {
    this.client.sendAudioData(bytes);
  }
  endTurn() {}
  interrupt() {
    this.client.ClearBuffer();
  }
  async stop() {
    this.stopping = true;
    await this.client?.stop();
  }
}

class AnamRenderer {
  kind = "anam";
  async start(session) {
    this.client = createAnamClient(session.sessionToken, { disableInputAudio: true });
    this.client.addListener(AnamEvent.CONNECTION_CLOSED, (reason, details) => {
      note("face.closed", { kind: "anam", reason: errText(reason), details: details ? errText(details) : undefined, byUs: Boolean(this.stopping) });
      if (inCall && !this.stopping) endCall(`The video session ended (${reason}).`);
    });
    for (const ev of ["CONNECTION_ESTABLISHED", "SESSION_READY", "VIDEO_PLAY_STARTED", "AUDIO_STREAM_STARTED", "SERVER_WARNING", "TALK_STREAM_INTERRUPTED", "MESSAGE_DELIVERY_FAILED"]) {
      if (AnamEvent[ev]) this.client.addListener(AnamEvent[ev], (detail) => note(`anam.${ev.toLowerCase()}`, detail ? { detail: errText(typeof detail === "string" ? detail : JSON.stringify(detail)) } : {}));
    }
    await this.client.streamToVideoElement("faceVideo");
    this.stream = this.client.createAgentAudioInputStream({ encoding: "pcm_s16le", sampleRate: 16000, channels: 1 });
    showVideo(true);
  }
  audio(bytes) {
    try {
      this.stream.sendAudioChunk(bytes);
    } catch (err) {
      if (!this.audioFailed) note("face.audioError", { kind: "anam", error: errText(err) });
      this.audioFailed = true;
    }
    speaking(true);
  }
  endTurn() {
    try {
      this.stream.endSequence();
    } catch (err) {
      note("face.audioError", { kind: "anam", error: errText(err), at: "endSequence" });
    }
    setTimeout(() => performance.now() >= playbackEndsAt && speaking(false), Math.max(0, playbackEndsAt - performance.now()) + 100);
  }
  interrupt() {
    this.client.interruptPersona();
    this.stream.endSequence();
    speaking(false);
  }
  async stop() {
    this.stopping = true;
    await this.client?.stopStreaming();
  }
}

// Tavus runs on Daily. We join the room with no camera or mic (our own VAD handles listening),
// show the face's video and audio, and the server pushes the speech audio into the room.
class TavusRenderer {
  kind = "tavus";
  async start(session) {
    this.conversationId = session.conversationId;
    // Ask for the face's best video layer from the start. Daily otherwise guesses 1 Mbps of download
    // and ramps up, so the first part of the call looks soft and blocky.
    this.call = Daily.createCallObject({
      audioSource: false,
      videoSource: false,
      subscribeToTracksAutomatically: true,
      receiveSettings: { base: { video: { layer: 2 } }, initialReceiveBitrate: 4_000_000 },
    });
    const gotVideo = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The HD face didn't join the call in time.")), 45000);
      this.call.on("track-started", ({ participant, track }) => {
        if (participant?.local) return;
        if (track.kind === "video") {
          const st = track.getSettings?.() || {};
          note("tavus.video", { width: st.width || null, height: st.height || null, fps: st.frameRate ? Math.round(st.frameRate) : null });
          el.video.srcObject = new MediaStream([track]);
          el.video.play().catch(() => {});
          // What actually arrives once the bandwidth estimate has settled.
          setTimeout(() => el.video.videoWidth && note("tavus.videoSize", { width: el.video.videoWidth, height: el.video.videoHeight }), 10000);
          clearTimeout(timer);
          resolve();
        } else if (track.kind === "audio") {
          el.audio.srcObject = new MediaStream([track]);
          el.audio.play().catch(() => {});
        }
      });
    });
    this.call.on("app-message", ({ data }) => {
      const role = data?.properties?.role;
      if (role !== "pal" && role !== "replica") return;
      if (data.event_type === "conversation.started_speaking") speaking(true), note("tavus.startedSpeaking");
      if (data.event_type === "conversation.stopped_speaking") speaking(false), note("tavus.stoppedSpeaking");
    });
    this.call.on("left-meeting", () => {
      note("face.closed", { kind: "tavus", byUs: Boolean(this.stopping) });
      if (inCall && !this.stopping) endCall("The video session ended.");
    });
    this.call.on("error", (e) => (console.warn("Daily error", e), note("face.error", { kind: "tavus", error: errText(e?.errorMsg || e?.error || e) })));
    this.call.on("participant-joined", ({ participant }) => !participant?.local && note("tavus.faceJoined"));
    this.call.on("participant-left", ({ participant }) => !participant?.local && note("tavus.faceLeft"));
    const join = { url: session.conversationUrl, startVideoOff: true, startAudioOff: true };
    if (session.meetingToken) join.token = session.meetingToken;
    await this.call.join(join);
    await gotVideo;
    showVideo(true);
  }
  audio() {} // the server sends the audio to Tavus
  endTurn() {}
  interrupt() {
    this.call?.sendAppMessage({ message_type: "conversation", event_type: "conversation.interrupt", conversation_id: this.conversationId }, "*");
  }
  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    navigator.sendBeacon?.(`/api/clones/${id}/session/end`, new Blob([JSON.stringify({ conversationId: this.conversationId })], { type: "application/json" }));
    try {
      await this.call?.leave();
      await this.call?.destroy();
    } catch {}
    el.video.srcObject = null;
    el.audio.srcObject = null;
  }
}

const RENDERERS = { voice: VoiceRenderer, simli: SimliRenderer, anam: AnamRenderer, tavus: TavusRenderer };

// "You're joining as Mom", with a picker when this AI version is for more than one loved one.
function renderJoiningAs() {
  const name = lovedOne?.label || clone.lovedOneName;
  const many = (clone.lovedOnes || []).length > 1;
  el.subtitle.innerHTML = many
    ? `You're joining as <select id="joinAs" class="join-as">${clone.lovedOnes.map((p) => `<option value="${p.id}" ${p.id === lovedOne.id ? "selected" : ""}>${esc(p.label)}</option>`).join("")}</select>. Allow the microphone when asked.`
    : `You're joining as ${esc(name)}. Allow the microphone when asked.`;
  document.getElementById("joinAs")?.addEventListener("change", (e) => {
    lovedOne = clone.lovedOnes.find((p) => p.id === e.target.value) || lovedOne;
    history = []; // a different person: start a fresh conversation
    const url = new URL(location.href);
    url.searchParams.set("for", lovedOne.id);
    window.history.replaceState(null, "", url);
  });
}

// (After a call the server files what was said into both Life Stories, from its own call log.)

// ---------- Load + face progress ----------
async function load() {
  const res = await fetch(`/api/clones/${id}`);
  if (!res.ok) {
    el.title.textContent = "AI version not found";
    return;
  }
  clone = await res.json();
  document.title = `${clone.name} — TogetherMore`;
  el.photo.src = clone.photoUrl;
  el.who.innerHTML = `<span class="dot dot--ok"></span>${esc(clone.name)} · AI version`;
  el.title.textContent = `Call ${clone.name}`;
  lovedOne = clone.lovedOnes?.find((p) => p.id === wantedLovedOne) || clone.lovedOnes?.[0] || null;
  renderJoiningAs();
  el.start.hidden = false;
  el.notes.textContent = "Voice cloned with ElevenLabs · conversation by Claude · live face by Tavus or Anam. Not medical advice.";
  renderProgress();
  schedulePoll();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  const f = clone.faces || {};
  const pending = f.anam?.status === "creating" || ["creating", "training", "preview"].includes(f.tavus?.status);
  if (!pending) return;
  pollTimer = setTimeout(async () => {
    const r = await fetch(`/api/clones/${id}`).catch(() => null);
    if (r?.ok) {
      const before = JSON.stringify(clone.available);
      clone = await r.json();
      renderProgress(before !== JSON.stringify(clone.available));
    }
    schedulePoll();
  }, 15000);
}

const ago = (iso) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
};

function renderProgress(changed = false) {
  const f = clone.faces || {};
  const rows = [];
  const a = f.anam || {};
  if (a.status && a.status !== "off")
    rows.push([
      "Quick face",
      { creating: ["warn", "Being made… (about a minute)"], ready: ["ok", "Ready"], failed: ["bad", `Failed: ${a.error || "unknown error"}`] }[a.status] || ["", a.status],
    ]);
  const t = f.tavus || {};
  if (t.status && t.status !== "off") {
    const started = t.startedAt ? ` · started ${ago(t.startedAt)}` : "";
    rows.push([
      "HD face",
      {
        creating: ["warn", "Sending your video to Tavus…"],
        training: ["warn", `Preview being made (a few minutes)${started}`],
        preview: t.tuningFailed
          ? ["bad", "HD training failed. Only the watermarked preview works."]
          : ["warn", `Preview ready (watermarked). HD version training, usually a few hours${started}`],
        ready: ["ok", "Ready in full HD"],
        failed: ["bad", `Not available: ${t.error || "unknown error"}`],
      }[t.status] || ["", t.status],
    ]);
  }
  el.progress.hidden = !rows.length;
  el.progress.querySelector("div").innerHTML = rows
    .map(([name, [dot, text]]) => `<p class="small"><span class="dot dot--${dot}"></span> <b>${name}:</b> ${esc(text)}</p>`)
    .join("") +
    (clone.canRetryHd
      ? `<div style="display:grid;gap:6px"><button class="btn btn--ghost" type="button" id="retryHd" style="justify-self:start">Retry HD face</button>
         <input type="file" id="retryHdFile" accept="video/mp4,video/webm,video/quicktime" hidden />
         <small class="muted" id="retryHdNote">Fixed the problem (for example billing on the Tavus account)? This sends the training video to Tavus again.</small></div>`
      : "");

  // Face picker: "best available" plus each ready option, for side-by-side comparison.
  const keep = el.faceSelect.value;
  const options = clone.available || [];
  el.faceSelect.innerHTML =
    `<option value="">Best available (${esc(options[0]?.label || "Voice only")})</option>` +
    options.map((o) => `<option value="${o.kind}">${esc(o.label)}: ${esc(o.detail)}</option>`).join("");
  if ([...el.faceSelect.options].some((o) => o.value === keep)) el.faceSelect.value = keep;
  if (changed && inCall) el.notes.textContent = `A better face is ready: ${options[0]?.label}. Switch to it with the toggle on the video.`;
  renderFaceToggle();
}

// "Retry HD face": reuses the training video if the server still has it, otherwise asks for it again.
el.progress.addEventListener("click", (e) => {
  if (e.target.id !== "retryHd") return;
  if (e.target.dataset.pick) $("retryHdFile").click();
  else retryHd();
});
el.progress.addEventListener("change", (e) => {
  if (e.target.id === "retryHdFile" && e.target.files[0]) retryHd(e.target.files[0]);
});
async function retryHd(file = null) {
  const button = $("retryHd");
  const note = $("retryHdNote");
  button.disabled = true;
  const body = new FormData();
  try {
    if (file) {
      note.textContent = "Checking the video…";
      const info = await inspectVideoFile(file).catch(() => null);
      if (info && Math.min(info.width, info.height) < 1080) throw new Error(`That video is ${Math.min(info.width, info.height)}p. The HD face needs 1080p or higher.`);
      body.append("video", file);
      if (info) {
        body.append("videoWidth", info.width);
        body.append("videoHeight", info.height);
      }
    }
    const json = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/clones/${id}/faces/tavus/retry`);
      xhr.responseType = "json";
      xhr.upload.onprogress = (ev) => file && ev.lengthComputable && (note.textContent = `Uploading… ${Math.round((ev.loaded / ev.total) * 100)}%`);
      xhr.onload = () => resolve({ ok: xhr.status < 300, data: xhr.response || {} });
      xhr.onerror = () => reject(new Error("Upload failed. Check your connection and try again."));
      xhr.send(body);
    });
    if (!json.ok && json.data.needVideo) {
      note.textContent = `${json.data.error} Use the same video you recorded (1080p or higher).`;
      button.disabled = false;
      button.textContent = "Choose the training video";
      button.dataset.pick = "1";
      return;
    }
    if (!json.ok) throw new Error(json.data.error || "Retry failed.");
    clone = json.data;
    renderProgress();
    schedulePoll();
  } catch (err) {
    note.textContent = err.message;
    button.disabled = false;
  }
}

// Quick / HD toggle on the video. Shown once more than one real face can be used.
// Before a call it picks the face to start with; during a call it switches live.
function toggleChoices() {
  const seen = new Set();
  return (clone?.available || []).filter((o) => ["anam", "tavus"].includes(o.kind) && !seen.has(o.kind) && seen.add(o.kind));
}
function renderFaceToggle() {
  const choices = toggleChoices();
  el.faceToggle.hidden = choices.length < 2;
  if (el.faceToggle.hidden) return;
  const active = switching || (inCall ? face?.kind : el.faceSelect.value || clone.available[0]?.kind);
  el.faceToggle.innerHTML = choices
    .map((o) => {
      const name = o.kind === "anam" ? "Quick" : o.watermark ? "HD preview" : "HD";
      return `<button type="button" data-kind="${o.kind}" aria-pressed="${o.kind === active}" title="${esc(o.label)}: ${esc(o.detail)}"${switching ? " disabled" : ""}>${name}</button>`;
    })
    .join("");
}
el.faceToggle.addEventListener("click", (e) => {
  const kind = e.target.closest("button")?.dataset.kind;
  if (!kind) return;
  if (inCall) return switchFace(kind);
  el.faceSelect.value = kind;
  renderFaceToggle();
});
el.faceSelect.addEventListener("change", () => {
  if (inCall) switchFace(el.faceSelect.value || clone.available[0]?.kind || "voice");
  else renderFaceToggle();
});

// Starts a renderer for the requested face (or the best one). Falls back to voice only.
async function openFace(requested) {
  const session = await fetch(`/api/clones/${id}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ face: requested || undefined, callId }),
  })
    .then((r) => r.json())
    .catch((err) => ({ mode: "voice-only", warning: `Couldn't start the face: ${errText(err)}` }));
  if (session.warning) el.notes.textContent = session.warning;
  note("face.session", { requested: requested || "best", mode: session.mode, face: session.face?.kind, warning: session.warning || undefined });
  const faceT0 = performance.now();

  const kind = { tavus: "tavus", anam: "anam", simli: "simli" }[session.mode] || "voice";
  const endMeter = meterFor(session.meterId);
  let r = null;
  try {
    r = new RENDERERS[kind]();
    await r.start(session);
    const stop = r.stop.bind(r);
    r.stop = async () => {
      endMeter();
      return stop();
    };
    setFaceChip(kind === "voice" ? { kind, label: "Voice only" } : session.face || { kind, label: kind });
    note("face.started", { kind, ms: Math.round(performance.now() - faceT0) });
  } catch (err) {
    console.warn("Face failed, falling back to voice only", err);
    note("face.failed", { kind, error: errText(err), ms: Math.round(performance.now() - faceT0) });
    endMeter();
    await r?.stop().catch(() => {});
    r = new VoiceRenderer();
    await r.start();
    showVideo(false);
    el.notes.textContent = `Live face unavailable (${err?.message || err}). Using voice only.`;
    setFaceChip({ kind: "voice", label: "Voice only" });
  }
  return r;
}

// Face time is metered on the server for the admin spending view: a heartbeat every minute while the
// face is open, and an end signal when it closes. Returns the function that ends it.
function meterFor(meterId) {
  if (!meterId) return () => {};
  const beat = (what) => navigator.sendBeacon?.(`/api/clones/${id}/session/${what}`, new Blob([JSON.stringify({ meterId })], { type: "application/json" }));
  const timer = setInterval(() => beat("ping"), 60000);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    beat("end");
  };
}

// Swap the face mid-call. The mic, the conversation so far and the voice all carry on.
async function switchFace(kind) {
  if (!inCall || switching || face?.kind === kind) return renderFaceToggle();
  switching = kind;
  note("face.switch", { from: face?.kind || null, to: kind });
  el.faceSelect.value = kind;
  renderFaceToggle();
  current?.abort(); // stop whatever is being said; the new face picks up from the next turn
  clearTimeout(resumeTimer);
  vad?.setEnabled(false);
  playbackEndsAt = performance.now();
  el.caption.textContent = "";
  speaking(false);
  const label = toggleChoices().find((o) => o.kind === kind)?.label || "the other face";
  setStatus(`Switching to ${label}…`, "warn");
  const old = face;
  face = null;
  try {
    await old?.stop();
  } catch {}
  showVideo(false);
  const next = await openFace(kind);
  switching = null;
  if (!inCall) {
    await next.stop().catch(() => {});
    return renderFaceToggle();
  }
  face = next;
  el.notes.textContent = face.kind === kind ? `Switched to ${label}.` : el.notes.textContent;
  renderFaceToggle();
  listen();
}

function setFaceChip(choice) {
  const dot = choice.kind === "voice" ? "bad" : choice.watermark ? "warn" : "ok";
  el.faceChip.hidden = false;
  el.faceChip.innerHTML = `<span class="dot dot--${dot}"></span>${esc(choice.label)}${choice.watermark ? " · watermarked" : ""}`;
}

// ---------- Call ----------
el.start.addEventListener("click", startCall);

async function startCall() {
  el.start.disabled = true;
  el.error.hidden = true;
  setStatus("Connecting…", "warn");
  callId = crypto.randomUUID();
  callStartedAt = Date.now();
  note("call.start", { requestedFace: el.faceSelect.value || "best", lovedOne: lovedOne?.label || null, screen: `${innerWidth}x${innerHeight}`, online: navigator.onLine });
  try {
    mic = await new Mic().open();
    const track = mic.stream.getAudioTracks()[0];
    const settings = track?.getSettings?.() || {};
    note("mic.opened", {
      device: track?.label || null, sampleRate: mic.sampleRate, audioContext: mic.ctx.state,
      echoCancellation: settings.echoCancellation, noiseSuppression: settings.noiseSuppression, autoGainControl: settings.autoGainControl,
    });
    track?.addEventListener("ended", () => note("mic.lost", { why: "track ended" }));
    track?.addEventListener("mute", () => note("mic.muted", { why: "the browser or system muted the mic" }));
    track?.addEventListener("unmute", () => note("mic.unmuted"));
  } catch (err) {
    note("mic.failed", { error: errText(err) });
    flushLog();
    callId = null;
    el.start.disabled = false;
    return showError("Microphone access is needed for the call. Allow it in your browser and try again.");
  }

  inCall = true;
  face = await openFace(el.faceSelect.value);
  renderFaceToggle();

  el.overlay.hidden = true;
  el.controls.hidden = false;

  vad = await startVoiceDetection();
  stopLevels = trackLevels();
  levelTimer = setInterval(() => {
    el.level.style.width = `${Math.min(100, mic.level * 900)}%`;
  }, 80);

  // The AI version says hello first.
  await runTurn("greet", null);
}

// Silero (neural) voice detection, or the loudness-based detector if the model can't load.
async function startVoiceDetection() {
  const handlers = {
    onStart: () => {
      note("vad.speechStarted");
      setStatus("Listening…", "live");
      // They paused, we started answering, and now they're still talking: drop that answer (nothing
      // has been said yet) and send everything they said as one turn when they finish.
      if (busy && pending && !pending.speaking) {
        carry = pending.wav;
        note("turn.continued", { turn: pending.turnId, why: "they kept talking before the reply started" });
        pending.userEl?.remove();
        pending.continued = true;
        current?.abort();
        if (face?.kind === "tavus") face.interrupt(); // the server may already be sending it audio
      }
    },
    onUtterance: async (wav, stats) => {
      note("vad.utterance", { ...stats, bytes: wav.size });
      if (carry) [wav, carry] = [await joinWavs(carry, wav), null];
      runTurn("turn", wav);
    },
    onDiscard: (stats) => {
      note("vad.discarded", { ...stats, why: `only ${stats.speechMs ?? stats.voicedMs} ms sounded like speech (needs ${vad.minVoicedMs})` });
      if (carry) {
        const wav = carry;
        carry = null;
        return runTurn("turn", wav);
      }
      if (!busy) setStatus(muted ? "Muted" : "Your turn — go ahead and talk", muted ? "" : "ok");
    },
  };
  const t = performance.now();
  try {
    const { SileroDetector } = await voiceModule;
    const d = await Promise.race([
      SileroDetector.create(mic, handlers),
      new Promise((_, reject) => setTimeout(() => reject(new Error("the voice model took over 20 s to load")), 20000)),
    ]);
    note("vad.ready", { engine: "silero", loadMs: Math.round(performance.now() - t) });
    return d;
  } catch (err) {
    note("vad.fallback", { engine: "energy", error: errText(err) });
    const d = new VoiceDetector(mic, handlers);
    d.engine = "energy";
    return d;
  }
}

function listen(prompt = "Your turn — go ahead and talk") {
  if (!mic || busy || switching) return;
  // Wait until the AI version has finished speaking so the mic doesn't hear it. Video faces
  // (Tavus, Anam) play a little behind the audio we send, so give them more margin.
  const margin = !face || face.kind === "voice" ? 350 : face.kind === "tavus" ? 1200 : 900;
  const wait = Math.max(0, playbackEndsAt - performance.now()) + margin;
  clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => {
    if (busy || !vad) return;
    note("listening", { muted, waitedMs: Math.round(wait) });
    vad.setEnabled(!muted);
    setStatus(muted ? "Muted" : prompt, muted ? "" : "ok");
  }, wait);
}

// Two 16 kHz WAV clips → one (the second's samples appended to the first's).
async function joinWavs(a, b) {
  const [x, y] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
  const out = new Uint8Array(x.byteLength + y.byteLength - 44);
  out.set(new Uint8Array(x));
  out.set(new Uint8Array(y, 44), x.byteLength);
  const v = new DataView(out.buffer);
  v.setUint32(4, out.length - 8, true);
  v.setUint32(40, out.length - 44, true);
  return new Blob([out], { type: "audio/wav" });
}

async function runTurn(kind, wav) {
  const turnId = crypto.randomUUID().slice(0, 8);
  const turnT0 = performance.now();
  const since = () => Math.round(performance.now() - turnT0);
  let firstText = null;
  let firstAudio = null;
  let audioBytes = 0;
  note("turn.sent", { turn: turnId, kind, face: face?.kind || null, audioBytes: wav?.size || 0 });
  busy = true;
  let missed = false;
  let failed = false;
  // Silero keeps listening while we work out the reply, in case they were only pausing; it stops
  // as soon as the reply starts playing (the mic would hear it). The loudness detector stops now.
  const turnState = (pending = { turnId, wav, speaking: false, continued: false, userEl: null });
  if (!wav || vad?.engine !== "silero") vad?.setEnabled(false);
  setStatus(wav ? "Thinking…" : "Connecting…", "warn");
  current = new AbortController();
  const tavusConversationId = face?.kind === "tavus" ? face.conversationId : undefined;

  let body;
  let headers;
  if (wav) {
    body = new FormData();
    body.append("audio", wav, "turn.wav");
    body.append("history", JSON.stringify(history));
    if (tavusConversationId) body.append("tavusConversationId", tavusConversationId);
    if (lovedOne) body.append("lovedOneId", lovedOne.id);
    if (face) body.append("face", face.kind);
    body.append("callId", callId);
    body.append("turnId", turnId);
  } else {
    headers = { "Content-Type": "application/json" };
    body = JSON.stringify({ tavusConversationId, lovedOneId: lovedOne?.id, face: face?.kind, callId, turnId });
  }

  let userText = null;
  let reply = "";
  let replyEl = null;
  el.caption.textContent = "";
  playbackEndsAt = performance.now();

  // If the server goes quiet for this long, give up on the turn instead of waiting forever.
  const turn = current;
  let stalled = false;
  let watchdog;
  const quiet = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      stalled = true;
      turn.abort();
    }, 60000);
  };
  quiet();

  try {
    const res = await fetch(`/api/clones/${id}/${kind}`, { method: "POST", body, headers, signal: current.signal });
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || `Request failed (${res.status})`);
    for await (const msg of ndjson(res.body)) {
      quiet();
      if (msg.type === "transcript") {
        userText = msg.text;
        if (userText) turnState.userEl = addLog(lovedOne?.label || clone.lovedOneName, userText, true);
      } else if (msg.type === "text") {
        if (firstText === null) firstText = since();
        if (msg.reset) reply = "";
        reply += msg.delta;
        replyEl = replyEl || addLog(clone.name, "");
        replyEl.innerHTML = `<b>${esc(clone.name)}</b>${esc(reply)}`;
      } else if (msg.type === "sentence") {
        el.caption.textContent = msg.text;
        setStatus(`${clone.name} is talking`, "live");
      } else if (msg.type === "audio") {
        const bytes = msg.pcm ? b64ToBytes(msg.pcm) : null;
        const length = bytes ? bytes.length : msg.bytes || 0;
        if (firstAudio === null) {
          firstAudio = since();
          turnState.speaking = true;
          vad?.setEnabled(false);
        }
        audioBytes += length;
        playbackEndsAt = Math.max(playbackEndsAt, performance.now()) + (length / BYTES_PER_SECOND) * 1000;
        if (bytes) face?.audio(bytes);
      } else if (msg.type === "error") {
        note("turn.serverError", { turn: turnId, error: msg.error });
        throw new Error(msg.error);
      } else if (msg.type === "done") {
        note("turn.received", {
          turn: turnId, ms: since(), empty: Boolean(msg.empty), reason: msg.reason, heard: userText, firstTextMs: firstText, firstAudioMs: firstAudio,
          audioSeconds: +(audioBytes / BYTES_PER_SECOND).toFixed(2), face: face?.kind || null,
        });
        face?.endTurn();
        if (msg.empty && wav) {
          missed = true;
          if (msg.reason) el.notes.textContent = `Didn't catch that: ${msg.reason}`;
        }
        if (!msg.empty) {
          if (userText) history.push({ role: "user", content: userText });
          if (reply.trim()) history.push({ role: "assistant", content: reply.trim() });
          history = history.slice(-40);
        }
      }
    }
  } catch (err) {
    if (!stalled && err.name === "AbortError" && !turnState.continued) note("turn.cancelled", { turn: turnId, ms: since() });
    if (stalled || err.name !== "AbortError") {
      if (stalled) err = new Error("No answer from the server for a minute.");
      note(stalled ? "turn.stalled" : "turn.error", { turn: turnId, error: errText(err), ms: since(), firstTextMs: firstText, firstAudioMs: firstAudio });
      console.error(err);
      el.notes.textContent = `Problem: ${err.message}`;
      setStatus("Something went wrong — try again", "bad");
      failed = true;
    }
  } finally {
    clearTimeout(watchdog);
    if (pending === turnState) pending = null;
    if (current === turn) current = null;
    busy = false;
    if (turnState.continued) return setStatus("Listening…", "live"); // still talking; their next utterance carries this one
    setTimeout(() => {
      if (!busy) el.caption.textContent = "";
    }, Math.max(0, playbackEndsAt - performance.now()) + 1500);
    listen(failed ? "That didn’t go through — please say it again" : missed ? "Sorry, I didn’t catch that — go ahead" : undefined);
  }
}

function stopSpeaking() {
  note("interrupt");
  current?.abort();
  face?.interrupt();
  playbackEndsAt = performance.now();
  el.caption.textContent = "";
  busy = false;
  listen();
}

el.interrupt.addEventListener("click", stopSpeaking);
el.mute.addEventListener("click", () => {
  muted = !muted;
  note(muted ? "muted" : "unmuted");
  el.mute.classList.toggle("is-off", muted);
  el.mute.setAttribute("aria-label", muted ? "Unmute microphone" : "Mute microphone");
  if (muted) {
    vad?.setEnabled(false);
    setStatus("Muted");
  } else listen();
});
el.end.addEventListener("click", () => endCall());
addEventListener("pagehide", () => {
  if (inCall) {
    note("call.end", { reason: "page closed", seconds: Math.round((Date.now() - callStartedAt) / 1000) });
    flushLog();
    face?.stop();
  }
});

async function endCall(message) {
  if (!inCall) return;
  inCall = false;
  current?.abort();
  note("call.end", { reason: message || "hung up", seconds: Math.round((Date.now() - callStartedAt) / 1000), turns: history.filter((m) => m.role === "user").length });
  stopLevels?.();
  stopLevels = null;
  clearInterval(levelTimer);
  clearTimeout(resumeTimer);
  vad?.destroy();
  mic?.close();
  pending = carry = null;
  try {
    await face?.stop();
  } catch {}
  face = mic = vad = null;
  speaking(false);
  el.controls.hidden = true;
  el.overlay.hidden = false;
  showVideo(false);
  renderFaceToggle();
  el.title.textContent = "Call ended";
  el.subtitle.textContent = message || `Call ${clone.name} again any time.`;
  el.start.textContent = "Call again";
  el.start.disabled = false;
  setStatus("Not connected");
  flushLog();
  callId = null;
}

el.del.addEventListener("click", async () => {
  if (!clone || !confirm(`Delete ${clone.name}'s AI version? This also deletes the cloned voice and faces. It can't be undone.`)) return;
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
    speaking(true);
    src.onended = () => {
      this.sources.delete(src);
      if (!this.sources.size) speaking(false);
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

startAuth().then(load);
