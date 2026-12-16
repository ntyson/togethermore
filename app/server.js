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
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { Store } from "./lib/store.js";
import * as eleven from "./lib/elevenlabs.js";
import * as simli from "./lib/simli.js";
import * as anam from "./lib/anam.js";
import * as tavus from "./lib/tavus.js";
import { initialFaces, startFaceJobs, startTavusJob, canRetryTavus, sweepOldVideos, VIDEO_KEEP_DAYS, refreshFaces, availableFaces, pickFace, faceSummary } from "./lib/faces.js";
import { buildSystemPrompt } from "./lib/persona.js";
import { SentenceSplitter } from "./lib/sentences.js";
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

const store = new Store(DATA_DIR);
const usage = new Usage(DATA_DIR);
const who = (clone) => ({ clone: clone?.id, owner: clone?.ownerId || null });
await store.init();
const anthropic = new Anthropic();
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

// ---------- Sign-in ----------
// Clerk when its keys are set (see lib/auth.js), otherwise the old shared DEMO_PASSWORD prompt.
app.use(authMiddleware());

app.get("/healthz", (_req, res) => res.json({ ok: true }));
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(here, "public"), { extensions: ["html"] }));
app.get("/talk/:id", (_req, res) => res.sendFile(path.join(here, "public", "talk.html")));
app.get(["/sign-in", "/sign-up"], (_req, res) => res.sendFile(path.join(here, "public", "auth.html")));

// Every /api/clones/:id route: the AI version must exist and belong to the signed-in user (or they're an admin).
// Runs before uploads are read, so nobody can push files at someone else's AI version.
app.param("id", async (req, res, next, id) => {
  if (!req.path.startsWith("/api/")) return next();
  const clone = await store.get(id).catch(() => null);
  if (!clone || !canAccess(req.user, clone)) return res.status(404).json({ error: "Not found" });
  req.clone = clone;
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
  const file = store.videoPath(req.params.file);
  if (!file) return res.status(404).end();
  try {
    const st = await fs.stat(file);
    if (Date.now() - st.mtimeMs > VIDEO_KEEP_DAYS * 24 * 3600 * 1000) return res.status(404).end();
  } catch {
    return res.status(404).end();
  }
  res.set("Cache-Control", "no-store");
  res.sendFile(file);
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

// The signed-in user's own AI versions. (With the shared password there are no accounts, so it's all of them.)
const isMine = (user, c) => (user.local ? true : c.ownerId === user.id);
app.get("/api/clones", async (req, res) => {
  res.json((await store.list()).filter((c) => isMine(req.user, c)).map(publicClone));
});

app.get("/api/clones/:id", async (req, res) => {
  let clone = await store.get(req.params.id);
  if (!clone) return res.status(404).json({ error: "Not found" });
  clone = await refreshAll(clone);
  res.json(publicClone(clone));
});

app.get("/api/clones/:id/photo", async (req, res) => {
  const file = await store.photoPath(req.params.id);
  if (!file) return res.status(404).end();
  res.sendFile(file);
});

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
      if (!b.name || b.name.trim().length < 1) errors.name = "Name is required.";
      if (!b.lovedOneName || b.lovedOneName.trim().length < 1) errors.lovedOneName = "Who will they be talking to?";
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

      const clone = {
        id,
        ownerId: req.user.local ? null : req.user.id,
        ownerEmail: req.user.local ? null : req.user.email,
        ownerName: req.user.local ? null : req.user.name,
        name,
        relationship: (b.relationship || "").trim(),
        lovedOneName: b.lovedOneName.trim(),
        lovedOneRelationship: (b.lovedOneRelationship || "").trim(),
        speakingStyle: (b.speakingStyle || "").trim(),
        stories: (b.stories || "").trim(),
        topics: (b.topics || "").trim(),
        avoid: (b.avoid || "").trim(),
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
      if (clone.faces.anam?.status === "creating") usage.record("anam", "avatar", 1, who(clone));
      if (clone.faces.tavus?.status === "creating") usage.record("tavus", "face", 1, who(clone));

      // Build both faces in the background; the talk page polls for progress.
      startFaceJobs({ store, clone, still: photo, videoUrl: video ? `${publicBase(req)}/media/${video.filename}` : null }).catch((err) =>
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

    let file = clone.video?.file && store.videoPath(clone.video.file);
    if (file) file = await fs.stat(file).then(() => file, () => null);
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
    usage.record("tavus", "face", 1, who(updated));
    startTavusJob({ store, id: clone.id, label: `${clone.name}-${clone.id.slice(0, 8)}`, videoUrl: `${publicBase(req)}/media/${name}` }).catch((err) =>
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
      return res.json({ ...base, ...meter("tavus"), mode: "tavus", conversationId: conv.conversation_id, conversationUrl: conv.conversation_url, meetingToken: conv.meeting_token || null });
    }
    if (choice.kind === "anam") {
      const { sessionToken } = await anam.createSessionToken({ avatarId: clone.faces.anam.avatarId });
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
  await respond(res, clone, [], null, req, tavusTarget(req.body?.tavusConversationId, clone.id));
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
  await respond(res, clone, sanitizeHistory(history), req.file, req, tavusTarget(req.body?.tavusConversationId, clone.id));
});

function tavusTarget(conversationId, cloneId) {
  return conversationId && activeConversations.get(conversationId) === cloneId ? conversationId : null;
}

async function respond(res, clone, history, audioFile, req, tavusConversationId = null) {
  res.status(200);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  const send = (obj) => res.write(JSON.stringify(obj) + "\n");

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });

  try {
    if (!config.hasAnthropic) throw new Error("ANTHROPIC_API_KEY is not set on the server.");
    if (!config.hasEleven) throw new Error("ELEVENLABS_API_KEY is not set on the server.");

    const messages = [...history];
    if (audioFile) {
      const t0 = Date.now();
      const { text, reason, billed } = await transcribeTurn(audioFile, abort.signal);
      if (billed) usage.record("elevenlabs", "stt", wavSeconds(audioFile.buffer), who(clone));
      send({ type: "transcript", text, ms: Date.now() - t0 });
      if (!text || /^[([].*[)\]]$/.test(text)) {
        // Nothing usable was heard (a cough, background noise, a clip too short to transcribe).
        // That's not an error: just keep listening. The reason is shown in small print on the call page.
        send({ type: "done", empty: true, reason: reason || (text ? `Only heard ${text}` : "Speech-to-text heard no words.") });
        return res.end();
      }
      messages.push({ role: "user", content: text });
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

    const stream = anthropic.beta.messages.stream(
      {
        model: MODEL,
        max_tokens: 1024,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "low" },
        system: [{ type: "text", text: buildSystemPrompt(clone), cache_control: { type: "ephemeral" } }],
        messages,
      },
      { signal: abort.signal },
    );

    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        reply += event.delta.text;
        send({ type: "text", delta: event.delta.text });
        for (const sentence of splitter.push(event.delta.text)) audioQueue.say(sentence);
      }
    }
    const final = await stream.finalMessage();
    usage.claude(final, who(clone), audioFile ? "turn" : "greet");
    if (final.stop_reason === "refusal") {
      const fallbackLine = `I'm sorry, ${clone.lovedOneName}, let's talk about something else.`;
      reply = fallbackLine;
      send({ type: "text", reset: true, delta: fallbackLine });
      audioQueue.say(fallbackLine);
    } else {
      const rest = splitter.flush();
      if (rest) audioQueue.say(rest);
    }
    await audioQueue.finish();
    if (echo && !abort.signal.aborted) await echo.end();
    send({ type: "done", reply: reply.trim(), userText: audioFile ? messages[messages.length - 1].content : null });
  } catch (err) {
    if (abort.signal.aborted) return res.end();
    console.error("turn failed", err);
    send({ type: "error", error: friendlyError(err) });
  }
  res.end();
}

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

// ---------- Admin dashboard API (ADMIN_EMAILS only) ----------
app.use("/api/admin", requireAdmin);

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
  const file = req.clone.video?.file && store.videoPath(req.clone.video.file);
  if (!file) return res.status(404).json({ error: "The training video is no longer kept (videos are kept 7 days)." });
  res.set("Cache-Control", "no-store");
  res.sendFile(file, (err) => err && !res.headersSent && res.status(404).json({ error: "Video not found." }));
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
  const c = await store.patch(req.clone.id, (x) => {
    x.ownerId = owner?.id || null;
    x.ownerEmail = owner?.email || null;
    x.ownerName = owner?.name || null;
  });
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
      system: [{ type: "text", text: buildSystemPrompt(clone), cache_control: { type: "ephemeral" } }],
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

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`TogetherMore clone demo on http://localhost:${PORT}`);
  console.log(`  Claude: ${config.hasAnthropic ? MODEL : "MISSING ANTHROPIC_API_KEY"}`);
  console.log(`  ElevenLabs: ${config.hasEleven ? "ok" : "MISSING ELEVENLABS_API_KEY"}`);
  console.log(`  Anam (quick face): ${config.hasAnam ? `ok (${anam.AVATAR_MODEL})` : "not set"}`);
  console.log(`  Tavus (HD face): ${config.hasTavus ? "ok (phoenix-4.5)" : "not set"}`);
  console.log(`  Simli: ${config.hasSimli ? (useSimliForNewClones ? "ok" : "ok (existing clones only)") : "not set"}`);
  console.log(`  Data: ${DATA_DIR}`);
  console.log(`  Sign-in: ${AUTH_MODE}${AUTH_MODE === "clerk" ? ` (${ADMIN_EMAILS.size} admin email${ADMIN_EMAILS.size === 1 ? "" : "s"})` : AUTH_MODE === "open" ? " (no sign-in: local development only)" : ""}`);
});

// Railway stops the old container with SIGTERM on every deploy. Exit cleanly (code 0) so the old
// deployment isn't reported as "crashed": stop taking new requests, give open ones a moment, then exit.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    console.log(`${signal} received: shutting down cleanly`);
    usage.endAllCalls();
    server.close(() => process.exit(0));
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
