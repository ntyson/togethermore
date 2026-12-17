import { Mic, startRecording } from "/shared/recorder.js";
import { pickVideoType, stillFrame, inspectVideoFile, audioFromFile } from "/shared/video.js";

const form = document.getElementById("form");
const steps = [...document.querySelectorAll(".step")];
const stepPills = [...document.querySelectorAll("#steps li")];
// video: the training video (Blob/File); voice: WAV of the speaking part; still: square JPEG for the quick face
const state = { step: 0, video: null, voice: null, voiceSeconds: 0, still: null, width: 0, height: 0 };
// Tavus trains on 30 s of speaking, then 30 s still. Talking a little longer helps the voice clone;
// the server trims the HD face's copy to the last 30 s of talking + the still part (lib/trainvideo.js).
const MIN_TALK_SECONDS = 30;
const MAX_TALK_SECONDS = 75;
const STILL_SECONDS = 30;
const VIDEO_STEP = 1;
const LAST_STEP = 3;

import { startAuth } from "/build/auth.js";
const me = await startAuth();
const cfg = await fetch("/api/config").then((r) => r.json());

// Every AI version is for someone: make a loved-one profile first if there isn't one.
const people = await fetch("/api/people").then((r) => r.json());
if (!people.lovedOnes.length) location.replace("/people/new?then=create");
const wanted = new URLSearchParams(location.search).get("for");
document.getElementById("forWho").innerHTML = people.lovedOnes
  .map((p) => `<label><input type="checkbox" name="lovedOneIds" value="${p.id}" ${p.id === wanted || people.lovedOnes.length === 1 ? "checked" : ""}><span>${p.label.replace(/[&<>"']/g, "")}</span></label>`)
  .join("");
// Your name and how you talk come from your profile (shared by all your AI versions).
document.getElementById("form").elements.name.value = people.self.name || "";
document.getElementById("form").elements.speakingStyle.value = people.self.speakingStyle || "";
const chosen = () => [...document.querySelectorAll('input[name="lovedOneIds"]:checked')].map((x) => x.value);
const chosenLabels = () => chosen().map((id) => people.lovedOnes.find((p) => p.id === id)?.label).filter(Boolean);

// ---------- Step navigation ----------
function show(i) {
  state.step = i;
  steps.forEach((s, n) => (s.hidden = n !== i));
  stepPills.forEach((p, n) => {
    p.classList.toggle("is-active", n === i);
    p.classList.toggle("is-done", n < i);
  });
  window.scrollTo({ top: 0, behavior: "smooth" });
  if (i === VIDEO_STEP) startCamera();
  else if (!recording) stopCamera();
  if (i === LAST_STEP) renderSummary();
}
form.addEventListener("click", (e) => {
  const next = e.target.closest("[data-next]");
  const back = e.target.closest("[data-back]");
  if (recording && (next || back)) return;
  if (next && validate(state.step)) show(state.step + 1);
  if (back) show(state.step - 1);
});

function setErr(name, msg) {
  const el = form.querySelector(`[data-err="${name}"]`);
  if (el) el.textContent = msg || "";
}
function validate(i) {
  const v = (n) => (form.elements[n]?.value || "").trim();
  let ok = true;
  const need = (cond, name, msg) => {
    setErr(name, cond ? "" : msg);
    if (!cond) ok = false;
  };
  if (i === 0) {
    need(form.elements.consent.checked, "consent", "Please tick the box to give your consent.");
    need(v("consentName").length >= 2, "consentName", "Type your full name.");
  }
  if (i === VIDEO_STEP) {
    need(state.video && state.still && state.voice, "video", "Record or upload your video first.");
    if (ok) need(state.voiceSeconds >= MIN_TALK_SECONDS, "video", `We need at least ${MIN_TALK_SECONDS} seconds of you talking.`);
  }
  if (i === 2) {
    need(v("name").length >= 1, "name", "Your name is required.");
    need(chosen().length >= 1, "lovedOneIds", "Choose who this AI version is for.");
  }
  return ok;
}

// ---------- Camera ----------
const camVideo = document.getElementById("camVideo");
const reviewVideo = document.getElementById("reviewVideo");
const guide = document.getElementById("guide");
const camRes = document.getElementById("camRes");
const phase = document.getElementById("phase");
let camStream = null;
let mic = null;

const hdOk = (w, h) => Math.min(w, h) >= 1080;
const okLine = (ok, text) => `<li><span class="dot dot--${ok ? "ok" : "warn"}"></span> ${text}</li>`;
function describeRes(w, h) {
  if (!w) return "";
  const p = Math.min(w, h);
  return hdOk(w, h)
    ? okLine(true, `${w}×${h}: good for the HD face.`)
    : okLine(false, `${w}×${h} (${p}p). The quick face will work, but the HD face needs 1080p. For HD, film it on a phone and upload it.`);
}

// Live camera checks while they set up: resolution, real frame rate (webcams slow down in dim rooms,
// and Tavus needs 25 fps or more) and light on the face (dark, or backlit by a window behind them).
let checkTimer = null;
let lastChecks = null;
async function measureCamera() {
  const v = camVideo;
  if (!v.videoWidth) return null;
  let fps = null;
  if (v.requestVideoFrameCallback) {
    fps = await new Promise((resolve) => {
      let first = null;
      let frames = 0;
      const stop = setTimeout(() => resolve(null), 2500);
      const onFrame = (now, meta) => {
        if (first === null) first = meta.mediaTime;
        frames++;
        const span = meta.mediaTime - first;
        if (span >= 1.5) return clearTimeout(stop), resolve((frames - 1) / span);
        v.requestVideoFrameCallback(onFrame);
      };
      v.requestVideoFrameCallback(onFrame);
    });
  }
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 36;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(v, 0, 0, 64, 36);
  const px = ctx.getImageData(0, 0, 64, 36).data;
  let face = 0, nFace = 0, edge = 0, nEdge = 0;
  for (let y = 0; y < 36; y++) {
    for (let x = 0; x < 64; x++) {
      const i = (y * 64 + x) * 4;
      const l = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
      if (x >= 24 && x < 40 && y >= 6 && y < 24) (face += l), nFace++; // where the face sits in the guide
      else if (x < 10 || x >= 54 || y < 5) (edge += l), nEdge++;
    }
  }
  return { fps, face: face / nFace, edge: edge / nEdge };
}
async function runChecks() {
  if (!camStream || recording || state.video) return;
  const s = camStream.getVideoTracks()[0]?.getSettings() || {};
  const m = await measureCamera().catch(() => null);
  if (!camStream || recording || state.video) return;
  const lines = [describeRes(s.width, s.height)];
  if (m?.fps) {
    const fps = Math.round(m.fps);
    lines.push(
      fps >= 24
        ? okLine(true, `${fps} frames a second.`)
        : okLine(false, `Only ${fps} frames a second. Cameras slow down when it's too dark: add light in front of you.`),
    );
  }
  if (m) {
    if (m.face < 60) lines.push(okLine(false, "Your face looks dark. Face a window or turn on a lamp in front of you."));
    else if (m.edge - m.face > 45) lines.push(okLine(false, "Bright light behind you. Turn so the light is on your face instead."));
    else if (m.face > 225) lines.push(okLine(false, "Your face looks washed out. Soften the light or move back from it."));
    else lines.push(okLine(true, "Good light on your face."));
  }
  lastChecks = { width: s.width, height: s.height, fps: m?.fps ? Math.round(m.fps) : null, face: m ? Math.round(m.face) : null, edge: m ? Math.round(m.edge) : null };
  camRes.innerHTML = lines.join("");
}
function startChecks() {
  clearInterval(checkTimer);
  setTimeout(runChecks, 800);
  checkTimer = setInterval(runChecks, 3500);
}

async function startCamera() {
  if (state.video || camStream) return;
  const audio = { echoCancellation: false, noiseSuppression: true, autoGainControl: true };
  try {
    try {
      camStream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 }, facingMode: "user" },
        audio,
      });
    } catch (err) {
      if (err?.name === "NotAllowedError") throw err;
      camStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true }); // camera rejected the ideal settings
    }
    camVideo.srcObject = camStream;
    const s = camStream.getVideoTracks()[0].getSettings();
    camRes.innerHTML = describeRes(s.width, s.height);
    startChecks();
  } catch {
    camRes.innerHTML = "<li>Camera or microphone not available. Upload a video instead.</li>";
  }
}
function stopCamera() {
  clearInterval(checkTimer);
  camStream?.getTracks().forEach((t) => t.stop());
  camStream = null;
  mic?.close();
  mic = null;
}

// ---------- Guided recording: talk, then sit still ----------
// About 45 to 60 seconds read aloud: plenty for the voice, and the HD face gets the last 30.
const SCRIPT = `Hi, it's me. I just wanted to call and hear your voice. I've been thinking about you all morning.
You know what I remembered today? Those summer evenings when we'd sit outside until it got dark, and you'd tell me stories about when you were young. I loved those nights.
How are you feeling today? Did you have something good for breakfast? I had my coffee, a little too strong as usual, and I watched the birds at the feeder for a while.
The flowers are coming up, and it made me think of your garden and how proud you were of your roses.
I'm so glad we get to talk. I love you so much, and I'll talk to you again very soon.`;
const scriptEl = document.getElementById("script");
const camBox = document.getElementById("cam");
const scriptHtml = `<div class="prompter__cue"><span>↑ Your camera is just above. Read from here, out loud and clearly.</span><span id="promptTimer"></span></div>
  <div class="prompter__text" id="promptText">${SCRIPT.split("\n").map((p) => `<p>${p}</p>`).join("")}</div>`;
// The script scrolls on its own while they're talking (and waits while they pause). They can scroll it too.
let scrollAcc = 0;
function scrollPrompter(dt, talking) {
  const t = document.getElementById("promptText");
  if (!t || !talking) return;
  scrollAcc += dt * 9; // px per second, about reading pace at this size
  if (scrollAcc >= 1) {
    t.scrollTop += Math.floor(scrollAcc);
    scrollAcc -= Math.floor(scrollAcc);
  }
}

const recBtn = document.getElementById("recBtn");
const stillBtn = document.getElementById("stillBtn");
const timer = document.getElementById("timer");
const level = document.getElementById("level");
const recMsg = document.getElementById("recMsg");
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

let recording = null; // { recorder, chunks, voiceRec, phase, startedAt, stillStartedAt }
let tick = null;

recBtn.addEventListener("click", async () => {
  if (recording) return cancelRecording("Recording cancelled. Tap the red button to start again.");
  if (state.video) return resetVideo();
  if (!camStream) await startCamera();
  if (!camStream) return;
  const type = pickVideoType();
  if (!type) {
    recMsg.textContent = "This browser can't record video. Upload a video instead.";
    return;
  }
  mic = mic || (await new Mic().open(camStream));
  const chunks = [];
  // A high bitrate: the browser's encoder is quick and blocky at 6 Mbps, and every artifact ends up in the face.
  const recorder = new MediaRecorder(camStream, { mimeType: type, videoBitsPerSecond: 12_000_000, audioBitsPerSecond: 160_000 });
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.start(1000);
  clearInterval(checkTimer);
  recording = { recorder, chunks, type, voiceRec: startRecording(mic, { targetRate: Math.min(mic.sampleRate, 44100) }), phase: "talk", startedAt: performance.now(), lastTick: performance.now(), checks: lastChecks };
  recBtn.classList.add("is-recording");
  recBtn.setAttribute("aria-label", "Cancel recording");
  scriptEl.innerHTML = scriptHtml;
  scriptEl.hidden = false;
  phase.hidden = true; // instructions live in the prompter at the top, so their eyes stay near the camera
  recMsg.textContent = `Read the words at the top of the screen. Keep talking for at least ${MIN_TALK_SECONDS} seconds.`;
  tick = setInterval(onTick, 100);
});

function onTick() {
  const r = recording;
  if (!r) return;
  const nowMs = performance.now();
  const dt = (nowMs - r.lastTick) / 1000;
  r.lastTick = nowMs;
  level.style.width = `${Math.min(100, (mic?.level || 0) * 900)}%`;
  if (r.phase === "talk") {
    const s = (nowMs - r.startedAt) / 1000;
    timer.textContent = fmt(s);
    const pt = document.getElementById("promptTimer");
    if (pt) pt.textContent = s >= MIN_TALK_SECONDS ? "Finish your sentence, then tap “I'm done talking”" : `${Math.ceil(MIN_TALK_SECONDS - s)}s to go`;
    scrollPrompter(dt, s > 3 && (mic?.level || 0) > 0.012);
    if (s >= MIN_TALK_SECONDS) {
      stillBtn.hidden = false;
      recMsg.textContent = "Great. Finish your sentence, then tap “I'm done talking”.";
    }
    if (s >= MAX_TALK_SECONDS) startStill();
  } else if (r.phase === "still") {
    const left = STILL_SECONDS - (performance.now() - r.stillStartedAt) / 1000;
    timer.textContent = fmt(Math.max(0, left));
    const n = document.getElementById("stillCount");
    if (n) n.textContent = String(Math.ceil(Math.max(0, left)));
    // A neutral frame a few seconds into the still part makes the best avatar photo.
    if (!r.stillGrabbed && STILL_SECONDS - left >= 3) {
      r.stillGrabbed = true;
      stillFrame(camVideo).then((b) => (r.still = b)).catch(() => {});
    }
    if (left <= 0) {
      r.phase = "finishing";
      finishRecording();
    }
  }
}

stillBtn.addEventListener("click", startStill);
function startStill() {
  const r = recording;
  if (!r || r.phase !== "talk") return;
  r.voiceSeconds = (performance.now() - r.startedAt) / 1000;
  r.voice = r.voiceRec.stop();
  r.phase = "still";
  r.stillStartedAt = performance.now();
  stillBtn.hidden = true;
  // The still part teaches the face how to look while listening: eyes on the lens, lips closed, no movement.
  scriptEl.innerHTML = `<div class="prompter__still">↑ Look into your camera. Stay still. <span id="stillCount">${STILL_SECONDS}</span>
    <small>Lips gently closed, relaxed face, no talking or nodding. Your own picture is dimmed so it won't pull your eyes down.</small></div>`;
  camBox.classList.add("is-still");
  recMsg.textContent = "Almost done. Just relax and look at the camera.";
}

async function finishRecording() {
  const r = recording;
  clearInterval(tick);
  const stopped = new Promise((res) => (r.recorder.onstop = res));
  r.recorder.stop();
  await stopped;
  recording = null;
  const settings = camStream?.getVideoTracks()[0]?.getSettings() || {};
  const still = r.still || (await stillFrame(camVideo));
  const blob = new Blob(r.chunks, { type: r.type.split(";")[0] });
  setVideo({ video: blob, voice: r.voice, voiceSeconds: r.voiceSeconds, still, width: settings.width || camVideo.videoWidth, height: settings.height || camVideo.videoHeight });
  state.talkSeconds = r.voiceSeconds; // where the still part starts, for the server's trim
  state.checks = r.checks;
  stopCamera();
}

function cancelRecording(msg) {
  clearInterval(tick);
  try {
    recording.recorder.stop();
    if (recording.phase === "talk") recording.voiceRec.cancel();
  } catch {}
  recording = null;
  resetUi(msg);
}

function setVideo({ video, voice, voiceSeconds, still, width, height }) {
  Object.assign(state, { video, voice, voiceSeconds, still, width, height, talkSeconds: null, checks: null });
  camBox.classList.remove("is-still");
  reviewVideo.src = URL.createObjectURL(video);
  reviewVideo.hidden = false;
  camVideo.hidden = true;
  guide.hidden = true;
  phase.hidden = true;
  scriptEl.hidden = true;
  stillBtn.hidden = true;
  level.style.width = "0";
  timer.textContent = fmt(voiceSeconds);
  recBtn.classList.remove("is-recording");
  recBtn.setAttribute("aria-label", "Record again");
  camRes.innerHTML = describeRes(width, height);
  recMsg.textContent =
    voiceSeconds < MIN_TALK_SECONDS
      ? `Only ${Math.round(voiceSeconds)} seconds of talking. Please record again and talk for at least ${MIN_TALK_SECONDS}.`
      : "Watch it back. If you're happy, continue. Tap the red button to record again.";
  setErr("video", "");
}

function resetVideo() {
  Object.assign(state, { video: null, voice: null, voiceSeconds: 0, still: null, width: 0, height: 0, talkSeconds: null, checks: null });
  reviewVideo.removeAttribute("src");
  resetUi("Tap the red button to start recording.");
  startCamera();
}
function resetUi(msg) {
  camBox.classList.remove("is-still");
  reviewVideo.hidden = true;
  camVideo.hidden = false;
  guide.hidden = false;
  phase.hidden = true;
  scriptEl.hidden = true;
  stillBtn.hidden = true;
  timer.textContent = "0:00";
  recBtn.classList.remove("is-recording");
  recBtn.setAttribute("aria-label", "Start recording");
  recMsg.textContent = msg;
  if (camStream) startChecks();
}

// ---------- Upload instead ----------
document.getElementById("upload").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  if (recording) cancelRecording("");
  if (file.size > 600 * 1024 * 1024) return setErr("video", "That file is over 600 MB. Please trim it or export at a lower bitrate.");
  recMsg.textContent = "Reading your video…";
  try {
    const info = await inspectVideoFile(file);
    const { wav, seconds } = await audioFromFile(file);
    stopCamera();
    // Whole-file audio includes the silent part; count roughly the talking part for the check.
    const talk = Number.isFinite(info.duration) ? Math.max(0, Math.min(seconds, info.duration) - STILL_SECONDS) : seconds;
    setVideo({ video: file, voice: wav, voiceSeconds: talk, still: info.still, width: info.width, height: info.height });
  } catch (err) {
    setErr("video", err.message || "This video couldn't be read. Try an MP4.");
    recMsg.textContent = "";
  }
});

// ---------- Stand-in face (legacy Simli only) ----------
if (cfg.useSimliForNewClones && cfg.standInFaces?.length) {
  document.getElementById("facePick").hidden = false;
  document.getElementById("faces").innerHTML = cfg.standInFaces
    .map((f, i) => `<label><input type="radio" name="standInFaceId" value="${f.id}" ${i === 0 ? "checked" : ""}><span>${f.name}</span></label>`)
    .join("");
}

// ---------- Review + submit ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
let stillUrl = null;
function renderSummary() {
  const v = (n) => (form.elements[n]?.value || "").trim();
  if (stillUrl) URL.revokeObjectURL(stillUrl);
  stillUrl = state.still ? URL.createObjectURL(state.still) : "";
  document.getElementById("summary").innerHTML = `
    <div style="display:flex;gap:16px;align-items:center">
      <img src="${stillUrl}" alt="" style="width:84px;height:84px;object-fit:cover;border-radius:14px">
      <div><h3 style="font-size:22px">${esc(v("name"))}</h3>
      <p class="muted">For ${esc(chosenLabels().join(", "))} · ${Math.round(state.voiceSeconds)}s of talking · ${state.width}×${state.height} video (${(state.video.size / 1e6).toFixed(0)} MB)</p></div>
    </div>`;
  const lines = ["Your voice will be ready in a few seconds."];
  if (cfg.hasAnam) lines.push("Your quick face will be ready in about a minute.");
  if (cfg.hasTavus)
    lines.push(
      hdOk(state.width, state.height)
        ? "Your HD face takes a few hours to train. A watermarked preview is ready in a few minutes, and calls switch to the HD face automatically when it's done."
        : "This video is below 1080p, so the HD face will be skipped. Upload a 1080p video to get it.",
    );
  if (!cfg.hasAnam && !cfg.hasTavus)
    lines.push(cfg.useSimliForNewClones ? "Your face takes Simli a few hours. Until then calls use the stand-in face you picked." : "No face provider is configured, so calls will be voice-only with your photo.");
  const note = document.getElementById("faceNote");
  note.hidden = false;
  note.textContent = lines.join(" ");
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  for (let i = 0; i < LAST_STEP; i++) {
    if (!validate(i)) return show(i);
  }
  const btn = document.getElementById("submit");
  const err = document.getElementById("submitError");
  const bar = document.getElementById("uploadBar");
  const fill = document.getElementById("uploadFill");
  const label = document.getElementById("submitLabel");
  btn.disabled = true;
  err.hidden = true;
  label.textContent = "Uploading your video…";
  document.getElementById("submitSpin").hidden = false;
  bar.hidden = false;

  const fd = new FormData();
  for (const id of chosen()) fd.append("lovedOneIds", id);
  for (const n of ["consentName", "name", "speakingStyle", "stories"]) {
    fd.append(n, (form.elements[n]?.value || "").trim());
  }
  fd.append("consent", form.elements.consent.checked ? "yes" : "no");
  const face = form.querySelector('input[name="standInFaceId"]:checked');
  if (face) fd.append("standInFaceId", face.value);
  fd.append("videoWidth", String(state.width || 0));
  fd.append("videoHeight", String(state.height || 0));
  if (state.talkSeconds) fd.append("talkSeconds", state.talkSeconds.toFixed(2));
  if (state.checks) fd.append("cameraChecks", JSON.stringify(state.checks));
  fd.append("photo", state.still, "still.jpg");
  fd.append("voice", state.voice, "voice.wav");
  const ext = /mp4/.test(state.video.type) ? "mp4" : /quicktime/.test(state.video.type) ? "mov" : "webm";
  fd.append("video", state.video, state.video.name || `training.${ext}`);

  try {
    const body = await post("/api/clones", fd, (p) => {
      fill.style.width = `${Math.round(p * 100)}%`;
      if (p >= 1) label.textContent = "Cloning your voice…";
    });
    stopCamera();
    location.href = `/talk/${body.id}?for=${chosen()[0]}`;
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
    btn.disabled = false;
    bar.hidden = true;
    label.textContent = "Try again";
    document.getElementById("submitSpin").hidden = true;
  }
});

// fetch() can't report upload progress, and the video can be large, so use XHR.
function post(url, body, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let json = {};
      try {
        json = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(json);
      else reject(new Error(json.error || `Something went wrong (${xhr.status}).`));
    };
    xhr.onerror = () => reject(new Error("Upload failed. Check your connection and try again."));
    xhr.send(body);
  });
}

show(0);
