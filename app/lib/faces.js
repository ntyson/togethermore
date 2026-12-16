// The two-stage face pipeline.
//
//   One training video ─┬─> still frame ─> Anam Cara-4 avatar     (about a minute, no watermark)  = "quick" face
//                       └─> Tavus Phoenix-4.5 face               (preview in minutes, watermarked;
//                                                                  tuned HD in a few hours)       = "HD" face
//
// Calls always use the best face that's ready: HD Tavus > Anam > watermarked Tavus preview >
// Simli (legacy) > voice only. The voice (ElevenLabs) and the conversation (Claude) never change.
import * as anam from "./anam.js";
import * as tavus from "./tavus.js";
import fs from "node:fs/promises";
import path from "node:path";

const STALE_MS = 10 * 60 * 1000; // a job still "creating" after this was lost to a restart
const TAVUS_POLL_MS = 30 * 1000;

export function initialFaces(config, { hasVideoForTavus, tavusSkipReason }) {
  return {
    anam: config.hasAnam ? { status: "creating", startedAt: now() } : { status: "off" },
    tavus: !config.hasTavus
      ? { status: "off" }
      : hasVideoForTavus
        ? { status: "creating", startedAt: now() }
        : { status: "failed", error: tavusSkipReason || "No training video." },
  };
}

// Kick off both face builds in the background. Each one records its own progress on the clone.
export function startFaceJobs({ store, clone, still, videoUrl }) {
  const id = clone.id;
  const label = `${clone.name}-${id.slice(0, 8)}`;
  const jobs = [];

  if (clone.faces?.anam?.status === "creating") {
    jobs.push(
      anam
        .createAvatar({ name: label, image: still.buffer, mimetype: still.mimetype, filename: "still.jpg" })
        .then((avatar) =>
          store.patch(id, (c) => {
            c.faces.anam = { status: "ready", avatarId: avatar.id, readyAt: now() };
          }),
        )
        .catch((err) =>
          store.patch(id, (c) => {
            c.faces.anam = { status: "failed", error: message(err) };
          }),
        ),
    );
  }

  if (clone.faces?.tavus?.status === "creating") jobs.push(startTavusJob({ store, id, label, videoUrl }));
  return Promise.allSettled(jobs);
}

// Send the training video to Tavus. Used at creation and by "Retry HD face".
export function startTavusJob({ store, id, label, videoUrl }) {
  return tavus
    .createFace({ name: label, videoUrl })
    .then((face) =>
      store.patch(id, (c) => {
        c.faces.tavus = { status: "training", faceId: face.face_id, startedAt: c.faces.tavus.startedAt, checkedAt: null };
      }),
    )
    .catch((err) =>
      store.patch(id, (c) => {
        c.faces.tavus = { status: "failed", error: message(err) };
      }),
    );
}

// The HD face can be retried after a failure (e.g. a billing problem on the Tavus account).
export function canRetryTavus(clone, config) {
  const t = clone.faces?.tavus;
  return Boolean(config.hasTavus && t && (t.status === "failed" || (t.status === "preview" && t.tuningFailed)));
}

// Poll Tavus (throttled) and mark jobs lost to a restart as failed. Returns the fresh clone.
export async function refreshFaces({ store, clone, config }) {
  const f = clone.faces;
  if (!f) return clone;
  const stale = (s) => s?.status === "creating" && Date.now() - Date.parse(s.startedAt || 0) > STALE_MS;
  if (stale(f.anam) || stale(f.tavus)) {
    clone = await store.patch(clone.id, (c) => {
      for (const k of ["anam", "tavus"]) {
        if (stale(c.faces[k])) c.faces[k] = { status: "failed", error: "Interrupted by a server restart." };
      }
    });
  }

  const t = clone.faces.tavus;
  if (!config.hasTavus || !t?.faceId || !["training", "preview"].includes(t.status)) return clone;
  if (t.checkedAt && Date.now() - Date.parse(t.checkedAt) < TAVUS_POLL_MS) return clone;
  try {
    const face = await tavus.getFace(t.faceId);
    clone = await store.patch(clone.id, (c) => {
      const prev = c.faces.tavus;
      const next = { ...prev, checkedAt: now(), progress: face.training_progress ?? null };
      if (face.status === "error") Object.assign(next, { status: "failed", error: face.error_message || "Tavus could not build the face from this video." });
      else if (face.status === "completed" && face.finetune_status === "completed") Object.assign(next, { status: "ready", readyAt: prev.readyAt || now() });
      else if (face.status === "completed" && face.finetune_status === "error")
        Object.assign(next, { status: "preview", tuningFailed: true, error: "HD tuning failed; only the watermarked preview is available." });
      else if (face.status === "completed") Object.assign(next, { status: "preview", previewAt: prev.previewAt || now() });
      c.faces.tavus = next;
    });
  } catch (err) {
    console.warn("tavus status check failed", message(err));
  }
  return clone;
}

// Training videos are kept for VIDEO_KEEP_DAYS after upload (so the HD face can be retried or the
// video reused), then deleted by sweepOldVideos. Deleting an AI version deletes its video at once.
export const VIDEO_KEEP_DAYS = 7;
export async function sweepOldVideos(store) {
  const cutoff = Date.now() - VIDEO_KEEP_DAYS * 24 * 3600 * 1000;
  let removed = 0;
  for (const name of await fs.readdir(store.uploadsDir).catch(() => [])) {
    const file = path.join(store.uploadsDir, name);
    const st = await fs.stat(file).catch(() => null);
    if (st?.isFile() && st.mtimeMs < cutoff) {
      await fs.rm(file, { force: true });
      removed++;
    }
  }
  for (const c of await store.list()) {
    if (!c.video?.file) continue;
    const exists = await fs.stat(store.videoPath(c.video.file) || "").then(() => true, () => false);
    if (!exists) await store.patch(c.id, (x) => (x.video = { ...x.video, file: null, removedAt: now() }));
  }
  if (removed) console.log(`deleted ${removed} training video(s) older than ${VIDEO_KEEP_DAYS} days`);
}

// Which faces can this clone use right now, best first?
export function availableFaces(clone, config) {
  const out = [];
  const t = clone.faces?.tavus;
  const a = clone.faces?.anam;
  if (config.hasTavus && t?.status === "ready") out.push({ kind: "tavus", label: "HD face", detail: "Tavus Phoenix-4.5, fully trained" });
  if (config.hasAnam && a?.status === "ready") out.push({ kind: "anam", label: "Quick face", detail: "Anam Cara-4" });
  if (config.hasTavus && t?.status === "preview")
    out.push({ kind: "tavus", label: "HD preview", detail: t.tuningFailed ? "Tavus preview (tuning failed, watermarked)" : "Tavus preview, watermarked until training finishes", watermark: true });
  if (config.hasSimli) {
    const own = clone.face?.status === "completed" && clone.face.faceId;
    out.push({ kind: "simli", label: own ? "Simli face" : "Stand-in face", detail: own ? "Simli Trinity" : "Simli preset face with your real voice" });
  }
  out.push({ kind: "voice", label: "Voice only", detail: "Photo with your real voice" });
  return out;
}

export function pickFace(clone, config, requested) {
  const all = availableFaces(clone, config);
  return (requested && all.find((f) => f.kind === requested)) || all[0];
}

// A short, human summary for the UI.
export function faceSummary(clone) {
  const f = clone.faces || {};
  return {
    anam: pick(f.anam, ["status", "error", "readyAt"]),
    tavus: pick(f.tavus, ["status", "error", "progress", "previewAt", "readyAt", "tuningFailed", "startedAt"]),
  };
}

function pick(o, keys) {
  if (!o) return { status: "off" };
  return Object.fromEntries(keys.filter((k) => o[k] !== undefined && o[k] !== null).map((k) => [k, o[k]]));
}
function now() {
  return new Date().toISOString();
}
function message(err) {
  return String(err?.message || err);
}
