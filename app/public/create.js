import { Mic, startRecording } from "/shared/recorder.js";

const form = document.getElementById("form");
const steps = [...document.querySelectorAll(".step")];
const stepPills = [...document.querySelectorAll("#steps li")];
const state = { step: 0, photo: null, voice: null, voiceSeconds: 0 };
const MIN_VOICE_SECONDS = 30;
const MAX_VOICE_SECONDS = 180;

const cfg = await fetch("/api/config").then((r) => r.json());

// ---------- Step navigation ----------
function show(i) {
  state.step = i;
  steps.forEach((s, n) => (s.hidden = n !== i));
  stepPills.forEach((p, n) => {
    p.classList.toggle("is-active", n === i);
    p.classList.toggle("is-done", n < i);
  });
  window.scrollTo({ top: 0, behavior: "smooth" });
  if (i === 1) startCamera();
  else stopCamera();
  if (i === 4) renderSummary();
}
form.addEventListener("click", (e) => {
  const next = e.target.closest("[data-next]");
  const back = e.target.closest("[data-back]");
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
  if (i === 1) need(Boolean(state.photo), "photo", "Take or upload a photo first.");
  if (i === 2) need(state.voice && state.voiceSeconds >= MIN_VOICE_SECONDS, "voice", `Record at least ${MIN_VOICE_SECONDS} seconds.`);
  if (i === 3) {
    need(v("name").length >= 1, "name", "Your name is required.");
    need(v("lovedOneName").length >= 1, "lovedOneName", "Who will they be talking to?");
  }
  return ok;
}

// ---------- Photo ----------
const camVideo = document.getElementById("camVideo");
const preview = document.getElementById("photoPreview");
const guide = document.getElementById("guide");
const snap = document.getElementById("snap");
const retake = document.getElementById("retake");
const camMsg = document.getElementById("camMsg");
let camStream = null;

async function startCamera() {
  if (state.photo || camStream) return;
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 1706 }, facingMode: "user" } });
    camVideo.srcObject = camStream;
    camMsg.textContent = "";
  } catch {
    camMsg.textContent = "Camera not available. Upload a photo instead.";
  }
}
function stopCamera() {
  camStream?.getTracks().forEach((t) => t.stop());
  camStream = null;
}
function setPhoto(blob) {
  state.photo = blob;
  preview.src = URL.createObjectURL(blob);
  preview.hidden = false;
  camVideo.hidden = true;
  guide.hidden = true;
  snap.hidden = true;
  retake.hidden = false;
  setErr("photo", "");
  stopCamera();
}
snap.addEventListener("click", () => {
  if (!camStream) return;
  const w = camVideo.videoWidth;
  const h = camVideo.videoHeight;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.translate(w, 0);
  ctx.scale(-1, 1); // un-mirror the selfie preview
  ctx.drawImage(camVideo, 0, 0, w, h);
  canvas.toBlob((b) => b && setPhoto(b), "image/jpeg", 0.92);
});
retake.addEventListener("click", () => {
  state.photo = null;
  preview.hidden = true;
  camVideo.hidden = false;
  guide.hidden = false;
  snap.hidden = false;
  retake.hidden = true;
  startCamera();
});
document.getElementById("upload").addEventListener("change", (e) => {
  const f = e.target.files[0];
  if (f) setPhoto(f);
});

// ---------- Voice ----------
const SCRIPT = `Hi, it's me. I just wanted to call and hear your voice. I've been thinking about you all morning.
You know what I remembered today? Those summer evenings when we'd sit outside until it got dark, and you'd tell me stories about when you were young. I loved those nights.
How are you feeling today? Did you have something good for breakfast? I had my coffee, a little too strong as usual, and I watched the birds at the feeder for a while.
The weather has been lovely lately. The flowers are coming up, and it made me think of your garden and how proud you were of your roses.
I'm so glad we get to talk. Whatever you're doing today, I hope it's peaceful and easy. I love you so much, and I'll talk to you again very soon.`;
document.getElementById("script").innerHTML = SCRIPT.split("\n").map((p) => `<p style="margin-bottom:12px">${p}</p>`).join("");

const recBtn = document.getElementById("recBtn");
const timer = document.getElementById("timer");
const level = document.getElementById("level");
const recMsg = document.getElementById("recMsg");
const playback = document.getElementById("playback");
let mic = null;
let rec = null;
let tick = null;

const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

recBtn.addEventListener("click", async () => {
  if (rec) return stopRec();
  try {
    mic = mic || (await new Mic().open());
  } catch {
    recMsg.textContent = "Microphone permission is needed to record your voice.";
    return;
  }
  rec = startRecording(mic, { targetRate: Math.min(mic.sampleRate, 44100) });
  recBtn.classList.add("is-recording");
  recBtn.setAttribute("aria-label", "Stop recording");
  playback.hidden = true;
  recMsg.textContent = "Recording… read the text above at your normal pace.";
  tick = setInterval(() => {
    const s = rec.seconds;
    timer.textContent = fmt(s);
    level.style.width = `${Math.min(100, mic.level * 900)}%`;
    if (s >= MIN_VOICE_SECONDS) recMsg.textContent = "Great. Keep going to about a minute, then tap stop.";
    if (s >= MAX_VOICE_SECONDS) stopRec();
  }, 100);
});

function stopRec() {
  clearInterval(tick);
  state.voiceSeconds = rec.seconds;
  state.voice = rec.stop();
  rec = null;
  level.style.width = "0";
  recBtn.classList.remove("is-recording");
  recBtn.setAttribute("aria-label", "Record again");
  playback.src = URL.createObjectURL(state.voice);
  playback.hidden = false;
  recMsg.textContent =
    state.voiceSeconds < MIN_VOICE_SECONDS
      ? `That was ${Math.round(state.voiceSeconds)} seconds. Please record at least ${MIN_VOICE_SECONDS}. Tap the button to try again.`
      : "Listen back. If you're happy, continue. Tap the red button to record again.";
  setErr("voice", "");
}

// ---------- Stand-in face ----------
if (cfg.hasSimli && cfg.standInFaces?.length) {
  document.getElementById("facePick").hidden = false;
  document.getElementById("faces").innerHTML = cfg.standInFaces
    .map((f, i) => `<label><input type="radio" name="standInFaceId" value="${f.id}" ${i === 0 ? "checked" : ""}><span>${f.name}</span></label>`)
    .join("");
}

// ---------- Review + submit ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
function renderSummary() {
  const v = (n) => (form.elements[n]?.value || "").trim();
  document.getElementById("summary").innerHTML = `
    <div style="display:flex;gap:16px;align-items:center">
      <img src="${preview.src}" alt="" style="width:84px;height:84px;object-fit:cover;border-radius:14px">
      <div><h3 style="font-size:22px">${esc(v("name"))}${v("relationship") ? `, ${esc(v("relationship"))}` : ""}</h3>
      <p class="muted">Will talk with ${esc(v("lovedOneName"))} · ${Math.round(state.voiceSeconds)}s of voice recorded</p></div>
    </div>`;
  const note = document.getElementById("faceNote");
  note.hidden = false;
  note.textContent = cfg.hasSimli
    ? "Your voice will be ready in a few seconds. Your own video face takes Simli a few hours to build. Until then, calls use the stand-in face you picked, with your real voice."
    : "Simli isn't configured on this server, so calls will be voice-only with your photo.";
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  for (let i = 0; i < 4; i++) {
    if (!validate(i)) return show(i);
  }
  const btn = document.getElementById("submit");
  const err = document.getElementById("submitError");
  btn.disabled = true;
  err.hidden = true;
  document.getElementById("submitLabel").textContent = "Cloning your voice…";
  document.getElementById("submitSpin").hidden = false;

  const fd = new FormData();
  for (const n of ["consentName", "name", "relationship", "lovedOneName", "lovedOneRelationship", "speakingStyle", "stories", "topics", "avoid"]) {
    fd.append(n, (form.elements[n]?.value || "").trim());
  }
  fd.append("consent", form.elements.consent.checked ? "yes" : "no");
  const face = form.querySelector('input[name="standInFaceId"]:checked');
  if (face) fd.append("standInFaceId", face.value);
  fd.append("photo", state.photo, state.photo.name || "photo.jpg");
  fd.append("voice", state.voice, "voice.wav");

  try {
    const res = await fetch("/api/clones", { method: "POST", body: fd });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Something went wrong (${res.status}).`);
    mic?.close();
    location.href = `/talk/${body.id}`;
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
    btn.disabled = false;
    document.getElementById("submitLabel").textContent = "Try again";
    document.getElementById("submitSpin").hidden = true;
  }
});

show(0);
