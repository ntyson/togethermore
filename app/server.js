// TogetherMore clone demo server.
//
// 1. Capture: a consenting person records ONE short video (speak, then sit still) and shares some stories.
//    - Voice (from the video)      -> ElevenLabs Instant Voice Clone        ready in seconds
//    - Still frame (from the video) -> Anam Cara-4 avatar ("quick face")   ready in about a minute
//    - The video itself             -> Tavus Phoenix-4.5 face ("HD face")   preview in minutes, HD in hours
// 2. Talk: the loved one speaks; we transcribe (ElevenLabs Scribe), Claude answers in the person's
//    voice and style, ElevenLabs speaks it as 16 kHz PCM, and the best face that's ready lip-syncs it.

import express from "express";
import multer from "multer";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { Store } from "./lib/store.js";
import { connect, ping } from "./lib/db.js";
import { importFiles } from "./lib/import-files.js";
import { CallLogs } from "./lib/calllog.js";
import * as eleven from "./lib/elevenlabs.js";
import * as simli from "./lib/simli.js";
import * as anam from "./lib/anam.js";
import * as tavus from "./lib/tavus.js";
import { initialFaces, startFaceJobs, startTavusJob, canRetryTavus, sweepOldVideos, VIDEO_KEEP_DAYS, refreshFaces, availableFaces, pickFace, faceSummary } from "./lib/faces.js";
import { buildSystemPrompt } from "./lib/persona.js";
import { People, TOPICS, addEntries, addCallNote, callNotesFor, cleanFields, coverage, lovedOneLabel } from "./lib/people.js";
import { interview, learnFromCall, summarize } from "./lib/memory.js";
import { SentenceSplitter } from "./lib/sentences.js";
import { prepareTrainingVideo } from "./lib/trainvideo.js";
import { Usage, elevenLabsAccount, anamAccount, anthropicAccount, clearLiveCache } from "./lib/usage.js";
import { AUTH_MODE, ADMIN_EMAILS, authMiddleware, requireAdmin, canAccess, clerkClient, getUserProfile, forgetUser, profile } from "./lib/auth.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3001;
const MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
const DATA_DIR = process.env.DATA_DIR || path.join(here, "data");

const config = {
  hasAnthropic: Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
  hasEleven: Boolean(process.env.ELEVENLABS_API_KEY),
  hasSimli: Boolean(process.env.SIMLI_API_KEY),
  hasAnam: Boolean(process.env.ANAM_API_KEY),
  hasTavus: Boolean(process.env.TAVUS_API_KEY),
};
// Simli was the original face provider (4-hour build). It's only used when neither Anam nor Tavus is set.
const useSimliForNewClones = config.hasSimli && !config.hasAnam && !config.hasTavus;
const activeConversations = new Map(); // Tavus conversation_id -> clone id
// How many AI versions a (non-admin) user may make. Each one costs a voice clone and face training.
const MAX_PER_USER = Number(process.env.MAX_AI_VERSIONS_PER_USER) || 3;
// The longest one conversational turn may take (hearing, thinking, speaking) before it is given up on.
const TURN_TIMEOUT_MS = 45_000;

// Postgres when DATABASE_URL is set (Railway); otherwise JSON files in DATA_DIR (local development).
const pool = process.env.DATABASE_URL ? await connect(process.env.DATABASE_URL) : null;
const store = new Store(DATA_DIR, pool);
const usage = new Usage(DATA_DIR, pool);
const who = (clone) => ({ clone: clone?.id, owner: clone?.ownerId || null });
await store.init();
const people = new People(DATA_DIR, pool);
await people.init();
const calls = new CallLogs(DATA_DIR, pool);
await calls.init();
if (pool) await importFiles(pool, DATA_DIR, store, { videosInBackground: true });
const anthropic = new Anthropic();
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

// ---------- Sign-in ----------
// Clerk when its keys are set (see lib/auth.js), otherwise the old shared DEMO_PASSWORD prompt.
app.use(authMiddleware());

// Always 200 (Railway's deploy check only needs the server up); "database" says whether Postgres answers.
app.get("/healthz", async (_req, res) => res.json({ ok: true, database: pool ? await ping(pool) : "files (no DATABASE_URL)" }));
app.use(express.json({ limit: "1mb" }));
// The voice-detection model and runtime (copied in by `npm run build`): sent gzipped when the browser
// accepts it (the runtime is 15 MB raw, under 4 MB gzipped), and cached for a day.
const VAD_TYPES = { ".wasm": "application/wasm", ".mjs": "text/javascript", ".onnx": "application/octet-stream" };
app.get("/build/vad/:file", (req, res, next) => {
  const file = path.basename(req.params.file);
  const type = VAD_TYPES[path.extname(file)];
  if (!type) return next();
  const full = path.join(here, "public", "build", "vad", file);
  const gz = /\bgzip\b/.test(req.headers["accept-encoding"] || "") && fsSync.existsSync(full + ".gz");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.setHeader("Vary", "Accept-Encoding");
  if (gz) res.setHeader("Content-Encoding", "gzip");
  res.type(type);
  res.sendFile(gz ? full + ".gz" : full, (err) => err && !res.headersSent && next());
});
app.use(express.static(path.join(here, "public"), { extensions: ["html"] }));
app.get("/talk/:id", (_req, res) => res.sendFile(path.join(here, "public", "talk.html")));
app.get(["/people/new", "/people/:pid"], (_req, res) => res.sendFile(path.join(here, "public", "person.html")));
app.get("/people/:pid/train", (_req, res) => res.sendFile(path.join(here, "public", "train.html")));
app.get(["/sign-in", "/sign-up"], (_req, res) => res.sendFile(path.join(here, "public", "auth.html")));
app.get("/admin/calls/:callId", (_req, res) => res.sendFile(path.join(here, "public", "calllog.html")));

// Every /api/clones/:id route: the AI version must exist and belong to the signed-in user (or they're an admin).
// Runs before uploads are read, so nobody can push files at someone else's AI version.
app.param("id", async (req, res, next, id) => {
  if (!req.path.startsWith("/api/")) return next();
  const clone = await store.get(id).catch(() => null);
  if (!clone || !canAccess(req.user, clone)) return res.status(404).json({ error: "Not found" });
  req.clone = clone;
  next();
});

// Every /api/people/:pid route: the profile must belong to the signed-in user (or they're an admin).
const ownerOf = (user) => (user.local ? null : { id: user.id, email: user.email, name: user.name });
const canAccessPerson = (user, p) => Boolean(user.isAdmin || (!user.local && p.ownerId === user.id));
app.param("pid", async (req, res, next, pid) => {
  if (!req.path.startsWith("/api/")) return next(); // pages check sign-in in the browser; their API calls are checked here
  const person = await people.get(pid).catch(() => null);
  if (!person || !canAccessPerson(req.user, person)) return res.status(404).json({ error: "Not found" });
  req.person = person;
  next();
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 3 } });
// Create uploads go to disk: the training video can be a few hundred MB.
const createUpload = multer({
  storage: multer.diskStorage({
    destination: store.uploadsDir,
    filename: (_req, file, cb) => {
      const ext = /mp4|quicktime/.test(file.mimetype) ? (file.mimetype.includes("quicktime") ? "mov" : "mp4") : file.mimetype.includes("webm") ? "webm" : "bin";
      cb(null, `${crypto.randomBytes(32).toString("hex")}.${file.fieldname === "video" ? ext : `${file.fieldname}.tmp`}`);
    },
  }),
  limits: { fileSize: 600 * 1024 * 1024, files: 3 },
});

// The training video, for Tavus to download. Unguessable name, no password, expires after 48h.
app.get("/media/:file", async (req, res) => {
  const info = await store.videoInfo(req.params.file);
  if (!info || Date.now() - info.createdMs > VIDEO_KEEP_DAYS * 24 * 3600 * 1000) return res.status(404).end();
  await store.sendVideo(req.params.file, req, res);
});

// ---------- API ----------
app.get("/api/config", (_req, res) => {
  res.json({ ...config, useSimliForNewClones, model: MODEL, standInFaces: simli.STAND_IN_FACES });
});

app.get("/api/auth/config", (_req, res) => {
  res.json({ mode: AUTH_MODE, publishableKey: AUTH_MODE === "clerk" ? process.env.CLERK_PUBLISHABLE_KEY : null });
});

app.get("/api/me", async (req, res) => {
  const mine = (await store.list()).filter((c) => isMine(req.user, c)).length;
  res.json({ ...req.user, mode: AUTH_MODE, aiVersions: mine, maxAiVersions: req.user.isAdmin ? null : MAX_PER_USER });
});

// Everything the home dashboard shows, in one request: you, your loved ones, your AI versions with
// the state of each part (voice, quick face, HD face), recent calls with their notes, and a few numbers.
// Faces still being made are checked with their provider, but never for long: the page asks again
// every 20 seconds while anything is in progress.
app.get("/api/dashboard", async (req, res) => {
  const owner = ownerOf(req.user);
  const [self, lovedOnes, all] = await Promise.all([people.selfFor(owner), people.lovedOnesFor(owner?.id || null), store.list()]);
  let mine = all.filter((c) => isMine(req.user, c));
  const busy = (c) => ["creating", "training", "preview"].includes(c.faces?.tavus?.status) || c.faces?.anam?.status === "creating" || ["pending", "processing"].includes(c.face?.status);
  if (mine.some(busy)) {
    const fresh = await Promise.race([
      Promise.all(mine.map((c) => (busy(c) ? refreshAll(c).catch(() => c) : c))),
      new Promise((r) => setTimeout(() => r(null), 2000)),
    ]);
    if (fresh) mine = fresh;
  }
  const recent = await calls.list(req.user.local ? { limit: 200 } : { ownerId: req.user.id, limit: 200 });
  const notes = new Map((self?.callNotes || []).map((n) => [n.callId, n]));
  const lovedLabel = new Map(lovedOnes.map((p) => [p.id, lovedOneLabel(p)]));
  const cloneName = new Map(all.map((c) => [c.id, c.name]));
  const minutes = (c) => (Number.isFinite(c.info?.seconds) ? c.info.seconds / 60 : Math.max(0, (Date.parse(c.lastAt) - Date.parse(c.startedAt)) / 60000));
  // Only calls where someone actually talked (the greeting alone doesn't count).
  const real = recent
    .filter((c) => c.turns > 1)
    .map((c) => ({
      id: c.id,
      at: c.startedAt,
      minutes: Math.round(minutes(c) * 10) / 10,
      turns: c.turns - 1,
      cloneId: c.cloneId,
      cloneName: cloneName.get(c.cloneId) || c.info?.cloneName || "AI version",
      lovedOneId: c.lovedOneId,
      lovedOne: lovedLabel.get(c.lovedOneId) || c.info?.lovedOne || null,
      note: notes.get(c.id)?.text || null,
    }));
  const week = Date.now() - 7 * 864e5;
  const thisWeek = real.filter((c) => Date.parse(c.at) > week);
  const lastCallWith = (pid) => real.find((c) => c.lovedOneId === pid) || null;
  const lastCallTo = (cid) => real.find((c) => c.cloneId === cid) || null;
  const videoUntil = (c) => (c.video?.file && c.createdAt ? new Date(Date.parse(c.createdAt) + VIDEO_KEEP_DAYS * 864e5).toISOString() : null);
  const missing = (p) => TOPICS[p.kind].filter(([id]) => id !== "calls" && id !== "other" && !coverage(p)[id]).map(([id, label]) => ({ id, label }));
  const count = mine.length;
  res.set("Cache-Control", "no-store");
  res.json({
    me: { id: req.user.id, name: req.user.name, email: req.user.email, isAdmin: req.user.isAdmin, mode: AUTH_MODE, aiVersions: count, maxAiVersions: req.user.isAdmin ? null : MAX_PER_USER },
    self: self ? { ...personSummary(self, mine), missing: missing(self) } : null,
    lovedOnes: lovedOnes.map((p) => ({ ...personSummary(p, mine), missing: missing(p), lastCall: lastCallWith(p.id), calls: real.filter((c) => c.lovedOneId === p.id).length })),
    clones: await Promise.all(
      mine.map(async (c) => ({
        ...(await withPeople(publicClone(c), c)),
        voiceReady: Boolean(c.voiceId),
        videoKeptUntil: videoUntil(c),
        lastCall: lastCallTo(c.id),
        calls: real.filter((x) => x.cloneId === c.id).length,
        inProgress: busy(c),
      })),
    ),
    calls: real.slice(0, 8),
    stats: {
      calls: real.length,
      callsThisWeek: thisWeek.length,
      minutesThisWeek: Math.round(thisWeek.reduce((n, c) => n + c.minutes, 0)),
      entries: (self?.story.length || 0) + lovedOnes.reduce((n, p) => n + p.story.length, 0),
    },
    services: req.user.isAdmin ? { anthropic: config.hasAnthropic, eleven: config.hasEleven, anam: config.hasAnam, tavus: config.hasTavus, simli: config.hasSimli } : null,
  });
});

// The signed-in user's own AI versions. (With the shared password there are no accounts, so it's all of them.)
const isMine = (user, c) => (user.local ? true : c.ownerId === user.id);
app.get("/api/clones", async (req, res) => {
  const list = (await store.list()).filter((c) => isMine(req.user, c));
  res.json(await Promise.all(list.map((c) => withPeople(publicClone(c), c))));
});

app.get("/api/clones/:id", async (req, res) => {
  let clone = await store.get(req.params.id);
  if (!clone) return res.status(404).json({ error: "Not found" });
  clone = await refreshAll(clone);
  res.json(await withPeople(publicClone(clone), clone));
});

app.get("/api/clones/:id/photo", async (req, res) => {
  const photo = await store.photo(req.params.id);
  if (!photo) return res.status(404).end();
  // Photos don't change once made: let the browser keep them (private: it's behind sign-in).
  res.set("Cache-Control", "private, max-age=86400");
  res.type(photo.mimetype).send(photo.buffer);
});

// The uploaded training video, cleaned up for Tavus (trimmed to 30 s talking + 30 s still, constant
// 30 fps H.264, SDR), then kept in the database. Resolves to the file name Tavus should download;
// the original if the clean-up isn't possible.
async function prepareAndKeep(cloneId, file, { talkSeconds, checks } = {}) {
  let name = file.filename;
  const prepared = await prepareTrainingVideo(file.path, { talkSeconds: Number(talkSeconds) || null }).catch((err) => (console.warn("training video", err), null));
  let camera = null;
  try {
    camera = checks ? JSON.parse(checks) : null;
  } catch {}
  if (prepared) {
    await store.patch(cloneId, (c) => {
      if (c.video?.file !== file.filename) return; // replaced meanwhile
      c.video = { ...c.video, file: prepared.name, bytes: prepared.info.bytes, mimetype: "video/mp4", original: { bytes: file.size, mimetype: file.mimetype }, prepared: prepared.info, camera };
    });
    await fs.rm(file.path, { force: true });
    name = prepared.name;
  } else if (camera) {
    await store.patch(cloneId, (c) => c.video && (c.video.camera = camera)).catch(() => {});
  }
  store.keepVideo(name).catch((err) => console.error("saving the training video failed", err));
  return name;
}

app.post(
  "/api/clones",
  createUpload.fields([{ name: "video", maxCount: 1 }, { name: "photo", maxCount: 1 }, { name: "voice", maxCount: 1 }]),
  async (req, res) => {
    const video = req.files?.video?.[0];
    const tmp = [req.files?.photo?.[0], req.files?.voice?.[0]].filter(Boolean).map((f) => f.path);
    let keepVideo = false;
    try {
      const b = req.body || {};
      const photo = await readUpload(req.files?.photo?.[0]);
      const voice = await readUpload(req.files?.voice?.[0]);
      const errors = {};
      if (b.consent !== "yes") errors.consent = "Consent is required.";
      if (!b.consentName || b.consentName.trim().length < 2) errors.consentName = "Type your full name to confirm consent.";
      // Who it's for: one or more of the user's loved-one profiles (made first, at /people/new).
      const owner = ownerOf(req.user);
      const ownedLovedOnes = await people.lovedOnesFor(owner?.id || null);
      const lovedOneIds = [].concat(b.lovedOneIds || []).flatMap((x) => String(x).split(",")).filter((x) => ownedLovedOnes.some((p) => p.id === x));
      if (!b.name || b.name.trim().length < 1) errors.name = "Name is required.";
      if (!lovedOneIds.length) errors.lovedOneIds = "Choose who this AI version is for.";
      if (!photo) errors.photo = "A photo is required.";
      if (!voice) errors.voice = "A voice recording is required.";
      if (Object.keys(errors).length) return res.status(400).json({ error: "Please fix the highlighted fields.", fields: errors });
      if (!config.hasEleven) return res.status(503).json({ error: "ELEVENLABS_API_KEY is not set on the server." });
      if (!req.user.isAdmin) {
        const count = (await store.list()).filter((c) => c.ownerId === req.user.id).length;
        if (count >= MAX_PER_USER)
          return res.status(403).json({ error: `You can have up to ${MAX_PER_USER} AI version${MAX_PER_USER === 1 ? "" : "s"}. Delete one to make another, or ask us for more.` });
      }

      const id = crypto.randomUUID();
      const name = b.name.trim();
      const firstLovedOne = ownedLovedOnes.find((p) => p.id === lovedOneIds[0]);
      b.lovedOneName = lovedOneLabel(firstLovedOne);

      // Voice clone (seconds). Everything else waits on this, so a bad recording fails fast.
      const { voice_id } = await eleven.createVoiceClone({
        name: `TogetherMore - ${name} - ${id.slice(0, 8)}`,
        description: `AI version of ${name} for ${b.lovedOneName}. Consent given by ${b.consentName}.`,
        audio: voice.buffer,
        filename: voice.originalname || "voice.wav",
        mimetype: voice.mimetype || "audio/wav",
      });
      usage.record("elevenlabs", "voice", 1, { clone: id, owner: req.user.local ? null : req.user.id });

      // Tavus needs at least 1080p. Skip it (with a clear reason) rather than burn a training run.
      const w = Number(b.videoWidth) || 0;
      const h = Number(b.videoHeight) || 0;
      const shortSide = Math.min(w, h);
      let tavusSkipReason = null;
      if (!video) tavusSkipReason = "No training video was uploaded.";
      else if (shortSide && shortSide < 1080) tavusSkipReason = `The video is ${shortSide}p. The HD face needs 1080p or higher.`;
      const faces = initialFaces(config, { hasVideoForTavus: !tavusSkipReason, tavusSkipReason });
      keepVideo = Boolean(video); // kept for VIDEO_KEEP_DAYS, see sweepOldVideos

      // Legacy Simli face (hours), only when it's the only face provider configured.
      let face = { status: "skipped", faceId: null, error: null };
      if (useSimliForNewClones) {
        try {
          const r = await simli.startFaceGeneration({ image: photo.buffer, filename: "photo.jpg", mimetype: photo.mimetype || "image/jpeg", faceName: `${name}-${id.slice(0, 8)}` });
          face = { status: "pending", faceId: r.face_id, error: null, message: r.message, dispatchAfter: r.dispatch_after || null };
        } catch (err) {
          face = { status: "failed", faceId: null, error: String(err.message || err) };
        }
      }

      // Personality lives on the user's own profile, shared by all their AI versions.
      const self = await people.selfFor(owner, { name });
      await people.patch(self.id, (p) => {
        p.name = name;
        if (b.speakingStyle?.trim()) p.speakingStyle = b.speakingStyle.trim();
        if (b.stories?.trim()) addEntries(p, [{ text: b.stories, topic: "shared" }], "onboarding");
      });
      const clone = {
        id,
        selfId: self.id,
        lovedOneIds,
        ownerId: req.user.local ? null : req.user.id,
        ownerEmail: req.user.local ? null : req.user.email,
        ownerName: req.user.local ? null : req.user.name,
        name,
        // Copies for older pages and the admin list; calls read the profiles.
        relationship: firstLovedOne.youAre || "",
        lovedOneName: b.lovedOneName,
        lovedOneRelationship: firstLovedOne.relationship || "",
        standInFaceId: simli.STAND_IN_FACES.some((f) => f.id === b.standInFaceId) ? b.standInFaceId : simli.STAND_IN_FACES[0].id,
        voiceId: voice_id,
        face,
        faces,
        video: video ? { file: keepVideo ? video.filename : null, width: w || null, height: h || null, bytes: video.size, mimetype: video.mimetype } : null,
        consent: { name: b.consentName.trim(), at: new Date().toISOString(), ip: req.ip },
        createdAt: new Date().toISOString(),
      };
      await store.save(clone, photo);
      res.status(201).json(publicClone(clone));
      // Trim and re-encode the video the way Tavus trains best (lib/trainvideo.js), then into the
      // database for safekeeping. Tavus can start downloading meanwhile: until the copy is done,
      // /media serves the local file.
      const tavusVideo = keepVideo ? prepareAndKeep(clone.id, video, { talkSeconds: b.talkSeconds, checks: b.cameraChecks }) : null;
      if (clone.faces.anam?.status === "creating") usage.record("anam", "avatar", 1, who(clone));
      if (clone.faces.tavus?.status === "creating") usage.record("tavus", "face", 1, who(clone));

      // Build both faces in the background; the talk page polls for progress.
      const base = publicBase(req);
      startFaceJobs({ store, clone, still: photo, videoUrl: tavusVideo ? tavusVideo.then((name) => `${base}/media/${name}`) : null }).catch((err) =>
        console.error("face jobs failed", err),
      );
    } catch (err) {
      console.error("create clone failed", err);
      if (!res.headersSent) res.status(502).json({ error: friendlyError(err) });
    } finally {
      await Promise.all(tmp.map((p) => fs.rm(p, { force: true })));
      if (video && !keepVideo) await fs.rm(video.path, { force: true });
    }
  },
);

// Retry the HD face, e.g. after a Tavus billing problem. Reuses the kept training video, or takes
// a new upload of it (older AI versions deleted the video when Tavus failed).
app.post("/api/clones/:id/faces/tavus/retry", createUpload.single("video"), async (req, res) => {
  const upload = req.file;
  let used = false;
  try {
    const clone = await store.get(req.params.id);
    if (!clone) return res.status(404).json({ error: "Not found" });
    if (!config.hasTavus) return res.status(503).json({ error: "TAVUS_API_KEY is not set on the server." });
    if (!canRetryTavus(clone, config)) return res.status(409).json({ error: "The HD face isn't in a state that can be retried." });

    const file = clone.video?.file && (await store.videoInfo(clone.video.file));
    const w = Number(req.body?.videoWidth) || 0;
    const h = Number(req.body?.videoHeight) || 0;
    if (upload) {
      const shortSide = Math.min(w, h);
      if (shortSide && shortSide < 1080) return res.status(400).json({ error: `That video is ${shortSide}p. The HD face needs 1080p or higher.` });
    } else if (!file) {
      return res.status(400).json({ needVideo: true, error: "The training video is no longer on the server. Choose it again to retry." });
    }

    const t = clone.faces.tavus;
    if (t.palId) await tavus.deletePal(t.palId).catch(() => {});
    if (t.faceId) await tavus.deleteFace(t.faceId).catch(() => {});
    const name = upload ? upload.filename : clone.video.file;
    const updated = await store.patch(clone.id, (c) => {
      if (upload && c.video?.file && c.video.file !== upload.filename) store.removeVideo(c.video.file).catch(() => {});
      if (upload) c.video = { file: upload.filename, width: w || null, height: h || null, bytes: upload.size, mimetype: upload.mimetype };
      c.faces.tavus = { status: "creating", startedAt: new Date().toISOString(), retried: (t.retried || 0) + 1 };
    });
    used = true;
    res.json(publicClone(updated));
    const ready = upload ? prepareAndKeep(clone.id, upload, {}) : Promise.resolve(name);
    usage.record("tavus", "face", 1, who(updated));
    const base = publicBase(req);
    startTavusJob({ store, id: clone.id, label: `${clone.name}-${clone.id.slice(0, 8)}`, videoUrl: ready.then((n) => `${base}/media/${n}`) }).catch((err) =>
      console.error("tavus retry failed", err),
    );
  } catch (err) {
    console.error("tavus retry failed", err);
    if (!res.headersSent) res.status(502).json({ error: friendlyError(err) });
  } finally {
    if (upload && !used) await fs.rm(upload.path, { force: true });
  }
});

app.delete("/api/clones/:id", async (req, res) => {
  res.json({ ok: true, problems: await deleteClone(req.clone) });
});

// Deletes an AI version everywhere: the cloned voice, both faces, the photo and the training video.
async function deleteClone(clone) {
  const problems = [];
  if (clone.voiceId && config.hasEleven) await eleven.deleteVoice(clone.voiceId).catch((e) => problems.push(`voice: ${e.message}`));
  if (clone.face?.faceId && config.hasSimli) await simli.deleteFace(clone.face.faceId).catch((e) => problems.push(`face: ${e.message}`));
  const a = clone.faces?.anam;
  if (a?.avatarId && config.hasAnam) await anam.deleteAvatar(a.avatarId).catch((e) => problems.push(`anam: ${e.message}`));
  const t = clone.faces?.tavus;
  if (t?.palId && config.hasTavus) await tavus.deletePal(t.palId).catch((e) => problems.push(`tavus pal: ${e.message}`));
  if (t?.faceId && config.hasTavus) await tavus.deleteFace(t.faceId).catch((e) => problems.push(`tavus face: ${e.message}`));
  await store.remove(clone.id);
  return problems;
}

// Start the live face for a call. Body: { face?: "tavus" | "anam" | "simli" | "voice" } (default: best ready).
// API keys never leave the server: the browser only gets short-lived tokens or a room URL.
app.post("/api/clones/:id/session", async (req, res) => {
  let clone = await store.get(req.params.id);
  if (!clone) return res.status(404).json({ error: "Not found" });
  clone = await refreshAll(clone);
  const choice = pickFace(clone, config, req.body?.face);
  const base = { face: choice, available: availableFaces(clone, config) };
  const callId = req.body?.callId;
  calls.server(callId, clone, "session.start", { requested: req.body?.face || "best", chosen: choice.kind, available: base.available.map((f) => f.kind) });
  // Face time is metered from here until the call page ends the session (or its heartbeat stops).
  const meter = (mode) => ({ meterId: usage.startCall(mode, who(clone)) });
  try {
    if (choice.kind === "tavus") {
      const t = clone.faces.tavus;
      const newPal = async () => {
        const id = (await tavus.createEchoPal({ name: `TogetherMore ${clone.name} ${clone.id.slice(0, 8)}`, faceId: t.faceId })).pal_id;
        await store.patch(clone.id, (c) => {
          c.faces.tavus.palId = id;
        });
        return id;
      };
      let palId = t.palId || (await newPal());
      const convName = `${clone.name} with ${clone.lovedOneName}`;
      let conv;
      try {
        conv = await tavus.createConversation({ palId, faceId: t.faceId, name: convName });
      } catch (err) {
        // PALs made before the catalog-voice fix use the face's own voice, which may still be
        // provisioning. Replace the PAL with one that names a ready voice, then try once more.
        if (!tavus.isVoiceNotReady(err)) throw err;
        console.warn(`Tavus voice not ready for ${clone.id}; replacing the PAL`);
        await tavus.deletePal(palId).catch(() => {});
        palId = await newPal();
        conv = await tavus.createConversation({ palId, faceId: t.faceId, name: convName });
      }
      activeConversations.set(conv.conversation_id, clone.id);
      calls.server(callId, clone, "session.ready", { mode: "tavus", conversationId: conv.conversation_id, palId });
      return res.json({ ...base, ...meter("tavus"), mode: "tavus", conversationId: conv.conversation_id, conversationUrl: conv.conversation_url, meetingToken: conv.meeting_token || null });
    }
    if (choice.kind === "anam") {
      const { sessionToken } = await anam.createSessionToken({ avatarId: clone.faces.anam.avatarId });
      calls.server(callId, clone, "session.ready", { mode: "anam", avatarId: clone.faces.anam.avatarId });
      return res.json({ ...base, ...meter("anam"), mode: "anam", sessionToken });
    }
    if (choice.kind === "simli") {
      const usingOwnFace = clone.face?.status === "completed" && clone.face.faceId;
      const faceId = usingOwnFace ? clone.face.faceId : clone.standInFaceId;
      const token = await simli.createSessionToken({ faceId });
      return res.json({ ...base, ...meter("simli"), mode: "simli", session_token: token.session_token, faceId, usingOwnFace: Boolean(usingOwnFace) });
    }
    return res.json({ ...base, mode: "voice-only" });
  } catch (err) {
    console.error(`${choice.kind} session failed`, err);
    calls.server(callId, clone, "session.warning", { face: choice.kind, error: friendlyError(err) });
    res.json({ ...base, mode: "voice-only", warning: `${choice.label} unavailable: ${friendlyError(err)}` });
  }
});

// End a Tavus conversation (Anam and Simli sessions are closed by the browser SDK).
app.post("/api/clones/:id/session/end", async (req, res) => {
  if (req.body?.meterId) usage.endCall(String(req.body.meterId), req.params.id);
  const convId = req.body?.conversationId;
  if (convId && activeConversations.get(convId) === req.params.id) {
    activeConversations.delete(convId);
    await tavus.endConversation(convId).catch((e) => console.warn("end conversation failed", e.message));
  }
  res.json({ ok: true });
});

// Heartbeat from the call page every minute while a face is open, so face time is metered even if
// the tab is closed without ending the call.
app.post("/api/clones/:id/session/ping", (req, res) => {
  if (req.body?.meterId) usage.pingCall(String(req.body.meterId), req.params.id);
  res.json({ ok: true });
});

// Greeting: the AI version says hello first, so the call opens naturally.
app.post("/api/clones/:id/greet", async (req, res) => {
  const clone = await store.get(req.params.id);
  if (!clone) return res.status(404).json({ error: "Not found" });
  await respond(res, clone, [], null, req, tavusTarget(req.body?.tavusConversationId, clone.id), await callPeople(clone, req.body?.lovedOneId));
});

// One conversational turn: audio in, transcript + reply text + 16 kHz PCM audio out (NDJSON stream).
app.post("/api/clones/:id/turn", upload.single("audio"), async (req, res) => {
  const clone = await store.get(req.params.id);
  if (!clone) return res.status(404).json({ error: "Not found" });
  if (!req.file) return res.status(400).json({ error: "No audio" });
  let history = [];
  try {
    history = JSON.parse(req.body.history || "[]");
  } catch {
    history = [];
  }
  await respond(res, clone, sanitizeHistory(history), req.file, req, tavusTarget(req.body?.tavusConversationId, clone.id), await callPeople(clone, req.body?.lovedOneId));
});

function tavusTarget(conversationId, cloneId) {
  return conversationId && activeConversations.get(conversationId) === cloneId ? conversationId : null;
}

// The two profiles a call needs: the family member's own (personality) and the loved one being called.
async function callPeople(clone, lovedOneId) {
  const ids = clone.lovedOneIds || [];
  const pick = ids.includes(lovedOneId) ? lovedOneId : ids[0];
  const [self, lovedOne] = await Promise.all([clone.selfId ? people.get(clone.selfId) : null, pick ? people.get(pick) : null]);
  return { self, lovedOne };
}

async function respond(res, clone, history, audioFile, req, tavusConversationId = null, { self = null, lovedOne = null } = {}) {
  res.status(200);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  const send = (obj) => !res.writableEnded && res.write(JSON.stringify(obj) + "\n");

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });
  // Where the turn is, with timings, for the log line at the end and the timeout message.
  const t0 = Date.now();
  const steps = [];
  let stage = audioFile ? "speech-to-text" : "Claude";
  const mark = (name) => steps.push(`${name} ${Date.now() - t0}ms`);
  // A turn should never hang: give up after TURN_TIMEOUT_MS and say which step was stuck.
  const face = tavusConversationId ? "tavus" : req.body?.face || "browser";
  const callId = req.body?.callId;
  const log = (type, data) => calls.server(callId, clone, type, { turn: req.body?.turnId || null, ...data });
  log("turn.start", { kind: audioFile ? "turn" : "greet", face, audioSeconds: audioFile ? Math.round(wavSeconds(audioFile.buffer) * 100) / 100 : null, historyLength: history.length });
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    console.error(`turn ${clone.id.slice(0, 8)} timed out (${face}) at ${stage}: ${steps.join(", ") || "no progress"}`);
    log("turn.timeout", { stage, steps, ms: Date.now() - t0 });
    if (!res.writableEnded) {
      send({ type: "error", error: `No answer after ${TURN_TIMEOUT_MS / 1000} seconds: stuck at ${stage}.` });
      res.end();
    }
    abort.abort();
  }, TURN_TIMEOUT_MS);
  res.on("close", () => clearTimeout(deadline));

  try {
    if (!config.hasAnthropic) throw new Error("ANTHROPIC_API_KEY is not set on the server.");
    if (!config.hasEleven) throw new Error("ELEVENLABS_API_KEY is not set on the server.");

    const messages = [...history];
    if (audioFile) {
      const { text, reason, billed } = await transcribeTurn(audioFile, abort.signal);
      mark("heard");
      log("turn.heard", { text, ms: Date.now() - t0 });
      if (billed) usage.record("elevenlabs", "stt", wavSeconds(audioFile.buffer), who(clone));
      send({ type: "transcript", text, ms: Date.now() - t0 });
      if (!text || /^[([].*[)\]]$/.test(text)) {
        // Nothing usable was heard (a cough, background noise, a clip too short to transcribe).
        // That's not an error: just keep listening. The reason is shown in small print on the call page.
        const why = reason || (text ? `Only heard ${text}` : "Speech-to-text heard no words.");
        log("turn.empty", { reason: why });
        send({ type: "done", empty: true, reason: why });
        return res.end();
      }
      messages.push({ role: "user", content: text });
      stage = "Claude";
    } else {
      messages.push({ role: "user", content: GREETING_CUE });
    }

    // Speak sentence by sentence: each sentence's TTS starts as soon as Claude finishes it,
    // and audio is sent strictly in order.
    // With a Tavus face, the server streams audio straight into the Tavus conversation (it plays
    // there, lip-synced); the browser just gets the durations. Otherwise the browser gets the PCM.
    const echo = tavusConversationId ? new tavus.EchoStream(tavusConversationId, crypto.randomUUID()) : null;
    const emit = echo
      ? (pcm) => {
          echo.push(pcm);
          send({ type: "audio", bytes: pcm.length });
        }
      : (pcm) => send({ type: "audio", pcm: pcm.toString("base64") });
    const audioQueue = new SpeechQueue(clone.voiceId, send, abort.signal, emit, (chars) => usage.record("elevenlabs", "tts", chars, who(clone)));
    const splitter = new SentenceSplitter();
    let reply = "";

    // Fast mode (Opus 5.5 at up to 2.5x the output speed, at twice the price) unless CLAUDE_FAST=off.
    // If the account can't use it, the turn is retried at normal speed and fast mode rests for 15 minutes.
    const params = {
      model: MODEL,
      max_tokens: 1024,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low" },
      system: [{ type: "text", text: buildSystemPrompt(clone, self, lovedOne), cache_control: { type: "ephemeral" } }],
      cache_control: { type: "ephemeral" }, // also cache the conversation so far, so later turns start sooner
      messages,
    };
    let final;
    for (let attempt = 0; ; attempt++) {
      const fast = attempt === 0 && fastModeOn();
      const stream = anthropic.beta.messages.stream(fast ? { ...params, speed: "fast" } : params, { signal: abort.signal });
      try {
        for await (const event of stream) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            if (!reply) {
              mark("first words");
              log("turn.firstWords", { ms: Date.now() - t0, model: MODEL, fast });
            }
            reply += event.delta.text;
            send({ type: "text", delta: event.delta.text });
            for (const sentence of splitter.push(event.delta.text)) audioQueue.say(sentence);
          }
        }
        final = await stream.finalMessage();
        break;
      } catch (err) {
        if (!fast || reply || abort.signal.aborted || ![400, 403, 404, 429].includes(err?.status)) throw err;
        fastOffUntil = Date.now() + 15 * 60_000;
        console.warn(`fast mode unavailable (${err.status}), using normal speed: ${String(err.message).slice(0, 200)}`);
        log("turn.fastModeOff", { status: err.status, error: String(err.message).slice(0, 300) });
      }
    }
    usage.claude(final, who(clone), audioFile ? "turn" : "greet");
    if (final.stop_reason === "refusal") {
      const fallbackLine = `I'm sorry, ${lovedOne ? lovedOneLabel(lovedOne) : clone.lovedOneName}, let's talk about something else.`;
      reply = fallbackLine;
      send({ type: "text", reset: true, delta: fallbackLine });
      audioQueue.say(fallbackLine);
    } else {
      const rest = splitter.flush();
      if (rest) audioQueue.say(rest);
    }
    mark("reply written");
    log("turn.reply", { text: reply, stop: final.stop_reason, model: final.model, ms: Date.now() - t0 });
    stage = "the cloned voice (ElevenLabs)";
    await audioQueue.finish();
    mark("voice done");
    if (echo && !abort.signal.aborted) {
      stage = "sending the voice to the HD face (Tavus)";
      await echo.end();
      mark("sent to Tavus");
    }
    if (timedOut) return;
    send({ type: "done", reply: reply.trim(), userText: audioFile ? messages[messages.length - 1].content : null });
    console.log(`turn ${clone.id.slice(0, 8)} ok (${face}): ${steps.join(", ")}`);
    log("turn.done", { steps, ms: Date.now() - t0 });
  } catch (err) {
    if (timedOut) return;
    if (abort.signal.aborted) {
      log("turn.cancelled", { stage, steps, ms: Date.now() - t0 });
      clearTimeout(deadline);
      return res.end();
    } else {
      console.error(`turn ${clone.id.slice(0, 8)} failed (${face}) at ${stage}: ${steps.join(", ") || "no progress"}`, err);
      log("turn.error", { stage, steps, error: friendlyError(err), detail: String(err?.message || err).slice(0, 500) });
      send({ type: "error", error: friendlyError(err) });
    }
  }
  clearTimeout(deadline);
  res.end();
}

let fastOffUntil = 0;
const fastModeOn = () => process.env.CLAUDE_FAST !== "off" && Date.now() >= fastOffUntil;

// Transcribes one recorded turn. Clips under ~0.4 s of audio are skipped (Scribe rejects them).
// If Scribe can't process a clip (4xx other than auth/rate limit) we treat it as "nothing heard"
// rather than failing the call; a 5xx or network error is retried once.
const MIN_TURN_BYTES = 44 + 16000 * 2 * 0.4; // 16 kHz mono 16-bit WAV
async function transcribeTurn(audioFile, signal) {
  if (audioFile.buffer.length < MIN_TURN_BYTES) return { text: "", reason: "The clip was too short." };
  const args = { audio: audioFile.buffer, filename: audioFile.originalname || "turn.wav", mimetype: audioFile.mimetype, signal };
  for (let attempt = 1; ; attempt++) {
    try {
      return { text: (await eleven.transcribe(args)).trim(), billed: true };
    } catch (err) {
      if (signal.aborted) throw err;
      const status = Number(/\((\d{3})\)/.exec(err.message)?.[1]) || 0;
      if (status >= 400 && status < 500 && ![401, 403, 429].includes(status)) {
        console.warn(`transcription skipped (${audioFile.buffer.length} bytes): ${err.message}`);
        return { text: "", reason: err.message };
      }
      if (attempt >= 2 || [401, 403].includes(status)) throw err;
      console.warn(`transcription retry: ${err.message}`);
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

// ---------- People: your profile, your loved ones, and their Life Stories ----------

// A user's own profile plus their loved ones, each with the AI versions linked to them.
app.get("/api/people", async (req, res) => {
  const owner = ownerOf(req.user);
  const [self, lovedOnes, clones] = await Promise.all([people.selfFor(owner), people.lovedOnesFor(owner?.id || null), store.list()]);
  const mine = clones.filter((c) => isMine(req.user, c));
  res.json({
    self: personSummary(self, mine),
    lovedOnes: lovedOnes.map((p) => personSummary(p, mine)),
    topics: TOPICS,
  });
});

function personSummary(p, clones = []) {
  const linked = p.kind === "self" ? clones.filter((c) => c.selfId === p.id) : clones.filter((c) => (c.lovedOneIds || []).includes(p.id));
  const { story, callNotes, ...rest } = p;
  return {
    ...rest,
    label: p.kind === "lovedOne" ? lovedOneLabel(p) : p.name || "You",
    entries: story.length,
    coverage: coverage(p),
    aiVersions: linked.map((c) => ({ id: c.id, name: c.name, photoUrl: `/api/clones/${c.id}/photo` })),
  };
}

// New loved-one profile. Body: { callName, name?, relationship, youAre?, setting?, loves?, avoid?, notes? }
app.post("/api/people", async (req, res) => {
  const f = cleanFields("lovedOne", req.body || {});
  const fields = {};
  if (!f.callName) fields.callName = "What do you call them?";
  if (!f.relationship) fields.relationship = "How are they related to you?";
  if (Object.keys(fields).length) return res.status(400).json({ error: "Please fill in the highlighted fields.", fields });
  const p = await people.create("lovedOne", ownerOf(req.user), f);
  res.status(201).json(personSummary(p));
});

// One profile with its whole Life Story.
app.get("/api/people/:pid", async (req, res) => {
  const p = req.person;
  const clones = (await store.list()).filter((c) => (p.ownerId ? c.ownerId === p.ownerId : isMine(req.user, c)));
  // Notes on recent calls live on the family member's own profile; a loved one's page shows theirs.
  const self = p.kind === "self" ? p : await people.selfFor(p.ownerId ? { id: p.ownerId } : null, { create: false });
  const loved = new Map((await people.lovedOnesFor(p.ownerId || null)).map((x) => [x.id, lovedOneLabel(x)]));
  const callNotes = callNotesFor(self, p.kind === "self" ? null : p.id)
    .slice(-20)
    .reverse()
    .map((n) => ({ at: n.at, text: n.text, with: loved.get(n.lovedOneId) || null }));
  res.json({ ...personSummary(p, clones), story: p.story, topics: TOPICS[p.kind], callNotes });
});

app.patch("/api/people/:pid", async (req, res) => {
  const f = cleanFields(req.person.kind, req.body || {});
  if (req.person.kind === "lovedOne" && (f.callName === "" || f.relationship === "")) return res.status(400).json({ error: "What you call them and how they're related can't be empty." });
  const p = await people.patch(req.person.id, (x) => Object.assign(x, f));
  res.json(personSummary(p));
});

// Deleting a loved one unlinks them from AI versions; your own profile can't be deleted here.
app.delete("/api/people/:pid", async (req, res) => {
  if (req.person.kind !== "lovedOne") return res.status(400).json({ error: "Your own profile can't be deleted." });
  await deletePerson(req.person);
  res.json({ ok: true });
});

async function deletePerson(p) {
  for (const c of await store.list())
    if ((c.lovedOneIds || []).includes(p.id))
      await store.patch(c.id, (x) => {
        x.lovedOneIds = x.lovedOneIds.filter((id) => id !== p.id);
      });
  await people.remove(p.id);
}

// Life Story entries: add, edit, delete by hand.
app.post("/api/people/:pid/story", async (req, res) => {
  let added = [];
  await people.patch(req.person.id, (p) => {
    added = addEntries(p, [{ text: req.body?.text, topic: req.body?.topic }], "manual");
  });
  if (!added.length) return res.status(400).json({ error: "Write something to add (or it's already there)." });
  res.status(201).json(added[0]);
});
app.patch("/api/people/:pid/story/:entryId", async (req, res) => {
  let entry = null;
  await people.patch(req.person.id, (p) => {
    entry = p.story.find((e) => e.id === req.params.entryId);
    if (!entry) return;
    if (typeof req.body?.text === "string" && req.body.text.trim()) entry.text = req.body.text.trim().slice(0, 6000);
    if (TOPICS[p.kind].some(([id]) => id === req.body?.topic)) entry.topic = req.body.topic;
    entry.editedAt = new Date().toISOString();
  });
  if (!entry) return res.status(404).json({ error: "Entry not found." });
  res.json(entry);
});
app.delete("/api/people/:pid/story/:entryId", async (req, res) => {
  await people.patch(req.person.id, (p) => {
    p.story = p.story.filter((e) => e.id !== req.params.entryId);
  });
  res.json({ ok: true });
});

// Training session, one step at a time. Body: { history: [{role, content}], focus? }.
// Files the latest answer into the Life Story and returns the interviewer's next question.
app.post("/api/people/:pid/training", async (req, res) => {
  if (!config.hasAnthropic) return res.status(503).json({ error: "ANTHROPIC_API_KEY is not set on the server." });
  const person = req.person;
  const self = person.kind === "self" ? person : await people.selfFor(person.ownerId ? { id: person.ownerId } : null, { create: false });
  const history = Array.isArray(req.body?.history) ? req.body.history : [];
  const focus = TOPICS[person.kind].some(([id]) => id === req.body?.focus) ? req.body.focus : null;
  try {
    const { data, message } = await interview(anthropic, { model: MODEL, person, self, history, focus });
    usage.claude(message, { owner: person.ownerId }, "training");
    let added = [];
    const updated = await people.patch(person.id, (p) => {
      added = addEntries(p, data.facts, "training");
    });
    res.json({ reply: data.reply, added, entries: updated.story.length, coverage: coverage(updated) });
  } catch (err) {
    console.error("training step failed", err);
    res.status(502).json({ error: friendlyError(err) });
  }
});

// End of a training session: rewrite the summary so calls get a compact, up-to-date Life Story.
app.post("/api/people/:pid/training/finish", async (req, res) => {
  res.json({ ok: true });
  refreshSummary(req.person.id).catch((err) => console.warn("summary failed", err.message));
});

async function refreshSummary(personId) {
  const person = await people.get(personId);
  if (!person || !person.story.length || !config.hasAnthropic) return;
  const self = person.kind === "self" ? person : await people.selfFor(person.ownerId ? { id: person.ownerId } : null, { create: false });
  const startedAt = new Date().toISOString();
  const { text, message } = await summarize(anthropic, { model: MODEL, person, self });
  usage.claude(message, { owner: person.ownerId }, "summary");
  if (text)
    await people.patch(personId, (p) => {
      p.summary = text;
      p.summaryAt = startedAt;
    });
}

// Voice answers in training sessions: browser audio in, text out (ElevenLabs Scribe).
app.post("/api/transcribe", upload.single("audio"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No audio" });
  if (!config.hasEleven) return res.status(503).json({ error: "ELEVENLABS_API_KEY is not set on the server." });
  try {
    const text = await eleven.transcribe({ audio: req.file.buffer, filename: req.file.originalname || "answer.webm", mimetype: req.file.mimetype });
    const seconds = Math.min(600, Math.max(0, Number(req.body?.seconds) || 0));
    usage.record("elevenlabs", "stt", seconds, { owner: req.user.local ? null : req.user.id });
    res.json({ text: text.trim() });
  } catch (err) {
    res.status(502).json({ error: friendlyError(err) });
  }
});

// Which loved ones an AI version is for. Body: { lovedOneIds: [...] } (the AI version owner's loved ones).
app.post("/api/clones/:id/links", async (req, res) => {
  const owned = await people.lovedOnesFor(req.clone.ownerId || null);
  const ids = [].concat(req.body?.lovedOneIds || []).filter((id) => owned.some((p) => p.id === id));
  const c = await store.patch(req.clone.id, (x) => {
    x.lovedOneIds = ids;
    const first = owned.find((p) => p.id === ids[0]);
    if (first) {
      x.lovedOneName = lovedOneLabel(first);
      x.lovedOneRelationship = first.relationship || "";
      x.relationship = first.youAre || "";
    }
  });
  res.json(await withPeople(publicClone(c), c));
});

// After a call: file what was said into both Life Stories (the loved one's, and your own, which every
// AI version of you shares) and keep a short note on the call, so the next one picks up from it.
// Runs from the server's own call log, so it doesn't depend on the browser: when the call page reports
// the end of a call, and every few minutes for calls that just went quiet (tab closed, phone locked).
// A call is learned again if it carried on after that (only the new turns count, so nothing is filed twice).
// Body (from the call page, still accepted): { callId }.
app.post("/api/clones/:id/calls", async (req, res) => {
  res.status(202).json({ ok: true });
  if (req.body?.callId) setTimeout(() => learnCall(String(req.body.callId)), 5000);
});

const learning = new Set();
async function learnCall(callId) {
  if (learning.has(callId) || !config.hasAnthropic) return;
  learning.add(callId);
  try {
    const call = await calls.get(callId);
    if (!call) return;
    const done = call.info?.learnedTurns || 0;
    if (call.turns <= done) return;
    const clone = await store.get(call.cloneId);
    const transcript = await calls.transcript(callId);
    // Mark first, so a failure doesn't retry forever; the error is kept on the call for the admin log.
    await calls.setInfo(callId, { learnedTurns: call.turns, learnedAt: new Date().toISOString() });
    if (!clone || !transcript.some((m) => m.role === "user")) return;
    const result = await learnFrom(clone, call.lovedOneId, transcript, callId);
    await calls.setInfo(callId, { learned: result });
    calls.server(callId, clone, "call.learned", result);
  } catch (err) {
    console.warn(`learning from call ${callId.slice(0, 8)} failed`, err.message);
    await calls.setInfo(callId, { learned: { error: String(err.message).slice(0, 300) } }).catch(() => {});
  } finally {
    learning.delete(callId);
  }
}

async function learnFrom(clone, lovedOneId, transcript, callId) {
  const { self, lovedOne } = await callPeople(clone, lovedOneId);
  if (!lovedOne) return { skipped: "no loved one on this call" };
  const { data, message } = await learnFromCall(anthropic, { model: MODEL, lovedOne, self, transcript });
  if (message) usage.claude(message, who(clone), "memory");
  const callTopic = (f) => ({ ...f, topic: f.topic === "other" ? "calls" : f.topic });
  let lovedAdded = [];
  let selfAdded = [];
  const loved = await people.patch(lovedOne.id, (x) => {
    lovedAdded = addEntries(x, (data.lovedOneFacts || []).map(callTopic), "call");
  });
  let me = null;
  if (self) {
    me = await people.patch(self.id, (x) => {
      selfAdded = addEntries(x, (data.selfFacts || []).map(callTopic), "call");
      const note = String(data.note || "").trim();
      if (note) addCallNote(x, { callId, lovedOneId: lovedOne.id, cloneId: clone.id, at: new Date().toISOString(), text: note.slice(0, 1500) });
    });
  }
  console.log(`call ${callId.slice(0, 8)}: filed ${lovedAdded.length} for ${lovedOneLabel(lovedOne)}, ${selfAdded.length} for ${self?.name || "self"}${data.note ? ", plus a call note" : ""}`);
  // Keep prompts compact: fold new entries into the summary once enough have piled up.
  for (const p of [loved, me]) if (p && p.story.filter((e) => !p.summaryAt || e.at > p.summaryAt).length >= 25) await refreshSummary(p.id);
  return { lovedOne: lovedAdded.length, self: selfAdded.length, note: Boolean(data.note?.trim()) };
}

// Calls that went quiet a few minutes ago with turns not yet learned from.
async function learnQuietCalls() {
  const quietFor = 3 * 60_000;
  for (const c of await calls.list({ limit: 200 })) {
    const age = Date.now() - Date.parse(c.lastAt);
    if (age > quietFor && age < 2 * 864e5 && c.turns > (c.info?.learnedTurns || 0)) await learnCall(c.id);
  }
}

// Adds the profiles an AI version belongs to: whose personality, and which loved ones it's for.
async function withPeople(pub, clone) {
  const ids = clone.lovedOneIds || [];
  const loved = (await Promise.all(ids.map((id) => people.get(id)))).filter(Boolean);
  return { ...pub, selfId: clone.selfId || null, lovedOnes: loved.map((p) => ({ id: p.id, label: lovedOneLabel(p), relationship: p.relationship || "" })) };
}

// When an admin gives an AI version to a user, its profiles go with it. If the user already has their
// own profile, the AI version's profile is merged into it.
async function moveProfiles(clone, owner) {
  let selfId = clone.selfId;
  const self = selfId ? await people.get(selfId) : null;
  if (self && self.ownerId !== owner.id) {
    const target = await people.selfFor(owner, { create: false });
    if (target) {
      await people.patch(target.id, (t) => {
        if (!t.speakingStyle && self.speakingStyle) t.speakingStyle = self.speakingStyle;
        if (!t.name && self.name) t.name = self.name;
        const known = new Set(t.story.map((e) => e.text));
        for (const e of self.story) if (!known.has(e.text)) t.story.push(e);
      });
      selfId = target.id;
      const stillUsed = (await store.list()).some((c) => c.id !== clone.id && c.selfId === self.id);
      if (!stillUsed) await people.remove(self.id);
    } else {
      await people.patch(self.id, (p) => {
        p.ownerId = owner.id;
        p.ownerEmail = owner.email || null;
      });
    }
  }
  for (const id of clone.lovedOneIds || [])
    await people.patch(id, (p) => {
      p.ownerId = owner.id;
      p.ownerEmail = owner.email || null;
    });
  return store.patch(clone.id, (x) => {
    x.selfId = selfId;
  });
}

// AI versions made before profiles existed: give each its owner's profile and a loved-one profile
// built from what was typed in the old wizard. Runs once per AI version, at startup.
async function migrateToProfiles() {
  for (const c of await store.list()) {
    if (c.selfId) continue;
    const owner = c.ownerId ? { id: c.ownerId, email: c.ownerEmail, name: c.ownerName } : null;
    const self = await people.selfFor(owner, { name: c.name });
    await people.patch(self.id, (p) => {
      if (!p.name) p.name = c.name;
      if (!p.speakingStyle && c.speakingStyle) p.speakingStyle = c.speakingStyle;
      if (c.stories) addEntries(p, [{ text: c.stories, topic: "shared" }], "onboarding");
    });
    const label = (c.lovedOneName || "").trim();
    let loved = label ? (await people.lovedOnesFor(owner?.id || null)).find((p) => lovedOneLabel(p).toLowerCase() === label.toLowerCase()) : null;
    if (!loved && label)
      loved = await people.create("lovedOne", owner, { callName: label, relationship: c.lovedOneRelationship || "", youAre: c.relationship || "", loves: c.topics || "", avoid: c.avoid || "" });
    await store.patch(c.id, (x) => {
      x.selfId = self.id;
      x.lovedOneIds = loved ? [loved.id] : [];
    });
    console.log(`Profiles: set up for AI version ${c.id.slice(0, 8)} (${c.name} → ${label || "no loved one"})`);
  }
}
await migrateToProfiles();


// ---------- Admin dashboard API (ADMIN_EMAILS only) ----------
// Call log events from the call page (batched, and by sendBeacon when the page closes).
// Body: { callId, meta?: { face, lovedOneId, lovedOneLabel, userAgent }, events: [{ t, type, ... }] }
app.post("/api/clones/:id/call-log", async (req, res) => {
  const { callId, meta, events } = req.body || {};
  if (!(await calls.ensure(callId, req.clone, meta || {}))) return res.status(400).json({ error: "Bad call id" });
  const list = Array.isArray(events) ? events.slice(0, 500) : [];
  await calls.add(callId, list, "browser");
  res.json({ ok: true });
  // The call is over: file what was said (after a moment, so the last turn's server records are in).
  if (list.some((e) => e?.type === "call.end")) setTimeout(() => learnCall(callId), 5000);
});

app.use("/api/admin", requireAdmin);

// Call logs, newest first. ?clone=<id> for one AI version.
app.get("/api/admin/calls", async (req, res) => {
  const list = await calls.list({ cloneId: req.query.clone || null, limit: Math.min(500, Number(req.query.limit) || 200) });
  const clones = new Map((await store.list()).map((c) => [c.id, c]));
  res.json({
    keepDays: 30,
    calls: list.map((c) => {
      const clone = clones.get(c.cloneId);
      return { ...c, cloneName: clone?.name || c.info?.cloneName || "(deleted)", ownerEmail: clone?.ownerEmail || null };
    }),
  });
});
app.get("/api/admin/calls/:callId", async (req, res) => {
  const call = await calls.get(req.params.callId);
  if (!call) return res.status(404).json({ error: "Call not found." });
  const clone = await store.get(call.cloneId);
  res.json({ ...call, cloneName: clone?.name || call.info?.cloneName || "(deleted)", ownerEmail: clone?.ownerEmail || null });
});

// Everything the dashboard shows: users, every AI version and its assets, and totals.
// Spending: metered usage priced with editable rates, plus live account status from each provider.
app.get("/api/admin/spend", async (req, res) => {
  if (req.query.fresh) clearLiveCache();
  const [summary, elevenlabs, anamLive, anthropicLive] = await Promise.all([usage.summary(), elevenLabsAccount(), anamAccount(), anthropicAccount()]);
  const clones = new Map((await store.list()).map((c) => [c.id, c]));
  for (const row of summary.byClone) {
    const c = clones.get(row.key);
    row.name = c ? c.name : "(deleted AI version)";
    row.ownerEmail = c?.ownerEmail || null;
  }
  for (const row of summary.byOwner) {
    if (!row.key) {
      row.name = "No owner / admin";
      continue;
    }
    const p = AUTH_MODE === "clerk" ? await getUserProfile(row.key).catch(() => null) : null;
    const owned = [...clones.values()].find((c) => c.ownerId === row.key);
    row.email = p?.email || owned?.ownerEmail || null;
    row.name = p?.name || owned?.ownerName || row.email || row.key;
  }
  res.json({
    ...summary,
    configured: { claude: config.hasAnthropic, elevenlabs: config.hasEleven, anam: config.hasAnam, tavus: config.hasTavus, simli: config.hasSimli },
    live: { elevenlabs, anam: anamLive, claude: anthropicLive },
  });
});

app.put("/api/admin/spend/rates", async (req, res) => {
  res.json({ rates: await usage.setRates(req.body || {}) });
});

app.get("/api/admin/overview", async (req, res) => {
  const clones = await Promise.all((await store.list()).map((c) => refreshAll(c).catch(() => c)));
  let users = [];
  let usersError = null;
  if (AUTH_MODE === "clerk") {
    try {
      for (let offset = 0; offset < 5000; offset += 500) {
        const page = await clerkClient.users.getUserList({ limit: 500, offset, orderBy: "-created_at" });
        users.push(...page.data.map(profile));
        if (page.data.length < 500) break;
      }
    } catch (err) {
      usersError = friendlyError(err);
    }
  }
  const byOwner = new Map();
  for (const c of clones) byOwner.set(c.ownerId, (byOwner.get(c.ownerId) || 0) + 1);
  users = users.map((u) => ({ ...u, aiVersions: byOwner.get(u.id) || 0 }));
  const names = new Map(users.map((u) => [u.id, u]));
  const items = clones.map((c) => adminClone(c, names.get(c.ownerId)));
  const bytes = items.reduce((n, c) => n + (c.video?.kept ? c.video.bytes || 0 : 0), 0);
  res.json({
    mode: AUTH_MODE,
    adminEmails: [...ADMIN_EMAILS],
    maxPerUser: MAX_PER_USER,
    users,
    usersError,
    clones: items,
    totals: {
      users: users.length,
      bannedUsers: users.filter((u) => u.banned).length,
      aiVersions: items.length,
      quickReady: items.filter((c) => c.faces.anam?.status === "ready").length,
      hdReady: items.filter((c) => c.faces.tavus?.status === "ready").length,
      hdTraining: items.filter((c) => ["creating", "training", "preview"].includes(c.faces.tavus?.status)).length,
      failed: items.filter((c) => c.faces.anam?.status === "failed" || c.faces.tavus?.status === "failed").length,
      unassigned: items.filter((c) => !c.ownerId).length,
      videoBytes: bytes,
    },
  });
});

function adminClone(c, owner) {
  const kept = Boolean(c.video?.file);
  return {
    ...publicClone(c),
    ownerId: c.ownerId || null,
    ownerEmail: owner?.email || c.ownerEmail || null,
    ownerName: owner?.name || c.ownerName || null,
    lovedOneName: c.lovedOneName,
    voiceId: c.voiceId || null,
    anamAvatarId: c.faces?.anam?.avatarId || null,
    tavusFaceId: c.faces?.tavus?.faceId || null,
    tavusPalId: c.faces?.tavus?.palId || null,
    video: c.video
      ? { kept, bytes: c.video.bytes || null, width: c.video.width || null, height: c.video.height || null, removedAt: c.video.removedAt || null }
      : null,
    consent: c.consent ? { name: c.consent.name, at: c.consent.at } : null,
    persona: { stories: (c.stories || "").length, speakingStyle: Boolean(c.speakingStyle), topics: Boolean(c.topics), avoid: Boolean(c.avoid) },
  };
}

// The training video, for admins to watch or download.
app.get("/api/admin/clones/:id/video", async (req, res) => {
  const sent = req.clone.video?.file && (await store.sendVideo(req.clone.video.file, req, res));
  if (!sent) res.status(404).json({ error: "The training video is no longer kept (videos are kept 7 days)." });
});

// Give an AI version to a user (e.g. ones made before sign-in existed). Body: { userId } or { userId: null }.
app.post("/api/admin/clones/:id/owner", async (req, res) => {
  const userId = req.body?.userId || null;
  let owner = null;
  if (userId) {
    try {
      owner = await getUserProfile(userId, { fresh: true });
    } catch {
      return res.status(400).json({ error: "That user doesn't exist." });
    }
  }
  let c = await store.patch(req.clone.id, (x) => {
    x.ownerId = owner?.id || null;
    x.ownerEmail = owner?.email || null;
    x.ownerName = owner?.name || null;
  });
  if (owner) c = await moveProfiles(c, owner);
  res.json(adminClone(c, owner));
});

const notSelfOrAdmin = async (req, res) => {
  if (AUTH_MODE !== "clerk") return res.status(400).json({ error: "User management needs Clerk sign-in to be set up." }), null;
  if (req.params.userId === req.user.id) return res.status(400).json({ error: "You can't do that to your own account." }), null;
  let target;
  try {
    target = await getUserProfile(req.params.userId, { fresh: true });
  } catch {
    return res.status(404).json({ error: "User not found." }), null;
  }
  if (target.isAdmin) return res.status(400).json({ error: "Admins can't be blocked or deleted here. Remove them from ADMIN_EMAILS first." }), null;
  return target;
};

// Block / unblock: a blocked user is signed out everywhere and can't sign back in (Clerk "ban").
app.post("/api/admin/users/:userId/ban", async (req, res) => {
  if (!(await notSelfOrAdmin(req, res))) return;
  await clerkClient.users.banUser(req.params.userId);
  forgetUser(req.params.userId);
  res.json({ ok: true });
});
app.post("/api/admin/users/:userId/unban", async (req, res) => {
  if (!(await notSelfOrAdmin(req, res))) return;
  await clerkClient.users.unbanUser(req.params.userId);
  forgetUser(req.params.userId);
  res.json({ ok: true });
});

// Delete a user. ?assets=delete also deletes their AI versions (voice, faces, video); otherwise they're kept unassigned.
app.delete("/api/admin/users/:userId", async (req, res) => {
  if (!(await notSelfOrAdmin(req, res))) return;
  const theirs = (await store.list()).filter((c) => c.ownerId === req.params.userId);
  const problems = [];
  for (const c of theirs) {
    if (req.query.assets === "delete") problems.push(...(await deleteClone(c)));
    else
      await store.patch(c.id, (x) => {
        x.ownerId = null;
      });
  }
  for (const p of await people.list((x) => x.ownerId === req.params.userId)) {
    if (req.query.assets === "delete") await deletePerson(p);
    else
      await people.patch(p.id, (x) => {
        x.ownerId = null;
        x.ownerEmail = null;
      });
  }
  await clerkClient.users.deleteUser(req.params.userId);
  forgetUser(req.params.userId);
  res.json({ ok: true, aiVersions: theirs.length, assetsDeleted: req.query.assets === "delete", problems });
});

// Self-test: open /api/clones/<id>/selftest in the browser. Runs each step of a call turn on its own
// (voice -> speech-to-text -> Claude) and says exactly which one fails and why.
app.get("/api/clones/:id/selftest", async (req, res) => {
  const clone = await store.get(req.params.id);
  if (!clone) return res.status(404).type("text").send("AI version not found.");
  const lines = [];
  const step = async (name, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      lines.push(`OK    ${name} (${Date.now() - t0} ms)${detail ? `: ${detail}` : ""}`);
      return true;
    } catch (err) {
      lines.push(`FAIL  ${name} (${Date.now() - t0} ms): ${friendlyError(err)}`);
      return false;
    }
  };
  let pcm = null;
  await step("Cloned voice (ElevenLabs text-to-speech)", async () => {
    const parts = [];
    const line = "Hello, this is a quick test of the call system.";
    usage.record("elevenlabs", "tts", line.length, who(clone), { selftest: true });
    for await (const chunk of eleven.streamSpeech({ voiceId: clone.voiceId, text: line })) parts.push(chunk);
    pcm = Buffer.concat(parts);
    if (!pcm.length) throw new Error("No audio came back.");
    return `${(pcm.length / 32000).toFixed(1)} s of audio`;
  });
  if (pcm) {
    await step("Speech-to-text (ElevenLabs Scribe), on that audio", async () => {
      const wav = pcmToWav(pcm, 16000);
      usage.record("elevenlabs", "stt", wavSeconds(wav), who(clone), { selftest: true });
      const text = await eleven.transcribe({ audio: wav, filename: "selftest.wav", mimetype: "audio/wav" });
      if (!text.trim()) throw new Error("It returned no words.");
      return `heard "${text.trim()}"`;
    });
  } else lines.push("SKIP  Speech-to-text (needs the voice step to work)");
  await step(`Conversation (Claude ${MODEL})`, async () => {
    const msg = await anthropic.beta.messages.stream({
      model: MODEL,
      max_tokens: 60,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low" },
      system: [{ type: "text", text: (({ self, lovedOne }) => buildSystemPrompt(clone, self, lovedOne))(await callPeople(clone)), cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: "Hi, it's me. How are you today?" }],
    }).finalMessage();
    usage.claude(msg, who(clone), "selftest");
    const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    if (!text) throw new Error(`No reply (stop reason: ${msg.stop_reason}).`);
    return `"${text.slice(0, 120)}"`;
  });
  res.type("text").send(`TogetherMore self-test for ${clone.name}\n\n${lines.join("\n")}\n`);
});

// Length of a 16 kHz mono 16-bit WAV (what the call page records), in seconds.
function wavSeconds(buf) {
  return Math.max(0, buf.length - 44) / 32000;
}

function pcmToWav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// Runs TTS requests concurrently but emits their audio strictly in sentence order.
class SpeechQueue {
  constructor(voiceId, send, signal, emit, onChars) {
    this.voiceId = voiceId;
    this.onChars = onChars;
    this.send = send;
    this.signal = signal;
    this.emit = emit;
    this.chain = Promise.resolve();
  }
  say(text) {
    const clean = text.replace(/\*+/g, "").trim();
    if (!clean) return;
    this.onChars?.(clean.length);
    const chunks = [];
    let notify = null;
    let ended = false;
    let failure = null;
    // Start fetching immediately; buffer until it's this sentence's turn.
    (async () => {
      try {
        for await (const pcm of eleven.streamSpeech({ voiceId: this.voiceId, text: clean, signal: this.signal })) {
          chunks.push(pcm);
          notify?.();
        }
      } catch (err) {
        failure = err;
      } finally {
        ended = true;
        notify?.();
      }
    })();
    this.chain = this.chain.then(async () => {
      this.send({ type: "sentence", text: clean });
      for (;;) {
        while (chunks.length) this.emit(chunks.shift());
        if (ended) break;
        await new Promise((r) => (notify = r));
        notify = null;
      }
      if (failure && !this.signal.aborted) throw failure;
    });
    // Mark as handled so a failure before finish() is awaited doesn't crash the process.
    this.chain.catch(() => {});
  }
  finish() {
    return this.chain;
  }
}

// ---------- helpers ----------
async function refreshAll(clone) {
  clone = await refreshFaces({ store, clone, config });
  return refreshFace(clone);
}

async function readUpload(file) {
  if (!file) return null;
  const buffer = await fs.readFile(file.path);
  return { buffer, mimetype: file.mimetype, originalname: file.originalname, size: file.size };
}

// The public origin Tavus should download from. Railway sets X-Forwarded-Proto; PUBLIC_URL overrides.
function publicBase(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, "");
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return `${req.protocol}://${req.get("host")}`;
}

async function refreshFace(clone) {
  const f = clone.face;
  if (!config.hasSimli || !f?.faceId || !["pending", "processing"].includes(f.status)) return clone;
  if (f.checkedAt && Date.now() - Date.parse(f.checkedAt) < 30_000) return clone;
  try {
    const s = await simli.generationStatus(f.faceId);
    const gen = (s.generations || []).find((g) => g.face_id === f.faceId) || s;
    clone = await store.patch(clone.id, (c) => {
      c.face = { ...c.face, status: gen.status === "not_found" ? f.status : gen.status, queuePosition: gen.queue_position ?? null, checkedAt: new Date().toISOString() };
    });
  } catch (err) {
    console.warn("face status check failed", err.message);
  }
  return clone;
}

const GREETING_CUE = "(The video call has just connected. Greet them warmly and briefly, by name.)";

function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  const out = history
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-40)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  // The call opens with the AI's greeting; the API needs the conversation to start with a user turn.
  if (out.length && out[0].role === "assistant") out.unshift({ role: "user", content: GREETING_CUE });
  return out;
}

function publicClone(c) {
  return {
    id: c.id,
    name: c.name,
    relationship: c.relationship,
    lovedOneName: c.lovedOneName,
    lovedOneRelationship: c.lovedOneRelationship,
    standInFaceId: c.standInFaceId,
    face: { status: c.face?.status, queuePosition: c.face?.queuePosition ?? null, error: c.face?.error || null },
    faces: faceSummary(c),
    canRetryHd: canRetryTavus(c, config),
    available: availableFaces(c, config),
    createdAt: c.createdAt,
    photoUrl: `/api/clones/${c.id}/photo`,
  };
}

function friendlyError(err) {
  const perm = /missing the permission (\w+)/.exec(err?.message || "");
  if (perm && /ElevenLabs/.test(err.message))
    return `The ElevenLabs API key doesn't have the "${perm[1].replace(/_/g, " ")}" permission. In ElevenLabs, edit the API key and turn it on (or make a new key with it), then update ELEVENLABS_API_KEY in Railway.`;
  if (err instanceof Anthropic.AuthenticationError) return "The Anthropic API key was rejected.";
  if (err instanceof Anthropic.RateLimitError) return "Claude is rate limited right now. Try again in a moment.";
  if (err instanceof Anthropic.APIError) return `Claude error ${err.status}: ${err.message}`;
  return String(err?.message || err);
}

// Errors thrown in API routes come back as JSON the pages can show.
app.use((err, req, res, _next) => {
  console.error(`${req.method} ${req.path} failed`, err);
  if (res.headersSent) return res.end();
  res.status(err.status || 500).json({ error: friendlyError(err) });
});

// Delete training videos older than VIDEO_KEEP_DAYS: once at start, then hourly.
const sweep = () => sweepOldVideos(store).catch((err) => console.warn("video sweep failed", err.message));
setTimeout(sweep, 10_000);
setInterval(sweep, 3600 * 1000).unref();
setInterval(() => usage.sweepCalls(), 60 * 1000).unref();
setInterval(() => learnQuietCalls().catch((err) => console.warn("learning from quiet calls failed", err.message)), 5 * 60_000).unref();
setInterval(() => calls.sweep().catch((err) => console.warn("call log sweep failed", err.message)), 3600 * 1000).unref();

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`TogetherMore clone demo on http://localhost:${PORT}`);
  console.log(`  Claude: ${config.hasAnthropic ? MODEL : "MISSING ANTHROPIC_API_KEY"}`);
  console.log(`  ElevenLabs: ${config.hasEleven ? "ok" : "MISSING ELEVENLABS_API_KEY"}`);
  console.log(`  Anam (quick face): ${config.hasAnam ? `ok (${anam.AVATAR_MODEL})` : "not set"}`);
  console.log(`  Tavus (HD face): ${config.hasTavus ? "ok (phoenix-4.5)" : "not set"}`);
  console.log(`  Simli: ${config.hasSimli ? (useSimliForNewClones ? "ok" : "ok (existing clones only)") : "not set"}`);
  console.log(`  Data: ${pool ? "Postgres (DATABASE_URL)" : `files in ${DATA_DIR} (set DATABASE_URL to use Postgres)`}`);
  console.log(`  Sign-in: ${AUTH_MODE}${AUTH_MODE === "clerk" ? ` (${ADMIN_EMAILS.size} admin email${ADMIN_EMAILS.size === 1 ? "" : "s"})` : AUTH_MODE === "open" ? " (no sign-in: local development only)" : ""}`);
});

// Railway stops the old container with SIGTERM on every deploy. Exit cleanly (code 0) so the old
// deployment isn't reported as "crashed": stop taking new requests, give open ones a moment, then exit.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    console.log(`${signal} received: shutting down cleanly`);
    usage.endAllCalls();
    const done = () => usage.flush().then(() => pool?.end()).catch(() => {}).finally(() => process.exit(0));
    server.close(done);
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
