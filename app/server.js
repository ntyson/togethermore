// TogetherMore clone demo server.
//
// 1. Capture: a consenting person records a photo, ~1 minute of their voice and some stories.
//    - Voice -> ElevenLabs Instant Voice Clone (ready in seconds)
//    - Photo -> Simli Trinity-2 face generation (takes hours; a stand-in face is used meanwhile)
// 2. Talk: the loved one speaks; we transcribe (ElevenLabs Scribe), Claude answers in the person's
//    voice and style, ElevenLabs speaks it as 16 kHz PCM, and the browser lip-syncs it with Simli.

import express from "express";
import multer from "multer";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { Store } from "./lib/store.js";
import * as eleven from "./lib/elevenlabs.js";
import * as simli from "./lib/simli.js";
import { buildSystemPrompt } from "./lib/persona.js";
import { SentenceSplitter } from "./lib/sentences.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3001;
const MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
const DATA_DIR = process.env.DATA_DIR || path.join(here, "data");

const config = {
  hasAnthropic: Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
  hasEleven: Boolean(process.env.ELEVENLABS_API_KEY),
  hasSimli: Boolean(process.env.SIMLI_API_KEY),
};

const store = new Store(DATA_DIR);
await store.init();
const anthropic = new Anthropic();
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

// ---------- Optional password protection (recommended: this demo stores voice clones) ----------
const DEMO_PASSWORD = process.env.DEMO_PASSWORD;
if (DEMO_PASSWORD) {
  app.use((req, res, next) => {
    if (req.path === "/healthz") return next();
    const header = req.headers.authorization || "";
    const [scheme, encoded] = header.split(" ");
    if (scheme === "Basic" && encoded) {
      const [, pass] = Buffer.from(encoded, "base64").toString().split(/:(.*)/s);
      const a = Buffer.from(pass || "");
      const b = Buffer.from(DEMO_PASSWORD);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
    }
    res.set("WWW-Authenticate", 'Basic realm="TogetherMore demo"').status(401).send("Password required");
  });
}

app.get("/healthz", (_req, res) => res.json({ ok: true }));
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(here, "public"), { extensions: ["html"] }));
app.get("/talk/:id", (_req, res) => res.sendFile(path.join(here, "public", "talk.html")));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 3 } });

// ---------- API ----------
app.get("/api/config", (_req, res) => {
  res.json({ ...config, model: MODEL, standInFaces: simli.STAND_IN_FACES });
});

app.get("/api/clones", async (_req, res) => {
  res.json((await store.list()).map(publicClone));
});

app.get("/api/clones/:id", async (req, res) => {
  let clone = await store.get(req.params.id);
  if (!clone) return res.status(404).json({ error: "Not found" });
  clone = await refreshFace(clone);
  res.json(publicClone(clone));
});

app.get("/api/clones/:id/photo", async (req, res) => {
  const file = await store.photoPath(req.params.id);
  if (!file) return res.status(404).end();
  res.sendFile(file);
});

app.post(
  "/api/clones",
  upload.fields([{ name: "photo", maxCount: 1 }, { name: "voice", maxCount: 1 }]),
  async (req, res) => {
    try {
      const b = req.body || {};
      const photo = req.files?.photo?.[0];
      const voice = req.files?.voice?.[0];
      const errors = {};
      if (b.consent !== "yes") errors.consent = "Consent is required.";
      if (!b.consentName || b.consentName.trim().length < 2) errors.consentName = "Type your full name to confirm consent.";
      if (!b.name || b.name.trim().length < 1) errors.name = "Name is required.";
      if (!b.lovedOneName || b.lovedOneName.trim().length < 1) errors.lovedOneName = "Who will they be talking to?";
      if (!photo) errors.photo = "A photo is required.";
      if (!voice) errors.voice = "A voice recording is required.";
      if (Object.keys(errors).length) return res.status(400).json({ error: "Please fix the highlighted fields.", fields: errors });
      if (!config.hasEleven) return res.status(503).json({ error: "ELEVENLABS_API_KEY is not set on the server." });

      const id = crypto.randomUUID();
      const name = b.name.trim();

      // Voice clone (seconds).
      const { voice_id } = await eleven.createVoiceClone({
        name: `TogetherMore - ${name} - ${id.slice(0, 8)}`,
        description: `AI version of ${name} for ${b.lovedOneName}. Consent given by ${b.consentName}.`,
        audio: voice.buffer,
        filename: voice.originalname || "voice.wav",
        mimetype: voice.mimetype || "audio/wav",
      });

      // Face (hours). Start it now; a stand-in face is used until it completes.
      let face = { status: "skipped", faceId: null, error: null };
      if (config.hasSimli) {
        try {
          const r = await simli.startFaceGeneration({
            image: photo.buffer,
            filename: photo.originalname || "photo.jpg",
            mimetype: photo.mimetype || "image/jpeg",
            faceName: `${name}-${id.slice(0, 8)}`,
          });
          face = { status: "pending", faceId: r.face_id, error: null, message: r.message, dispatchAfter: r.dispatch_after || null };
        } catch (err) {
          face = { status: "failed", faceId: null, error: String(err.message || err) };
        }
      }

      const clone = {
        id,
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
        consent: { name: b.consentName.trim(), at: new Date().toISOString(), ip: req.ip },
        createdAt: new Date().toISOString(),
      };
      await store.save(clone, photo);
      res.status(201).json(publicClone(clone));
    } catch (err) {
      console.error("create clone failed", err);
      res.status(502).json({ error: friendlyError(err) });
    }
  },
);

app.delete("/api/clones/:id", async (req, res) => {
  const clone = await store.get(req.params.id);
  if (!clone) return res.status(404).json({ error: "Not found" });
  const problems = [];
  if (clone.voiceId && config.hasEleven) await eleven.deleteVoice(clone.voiceId).catch((e) => problems.push(`voice: ${e.message}`));
  if (clone.face?.faceId && config.hasSimli) await simli.deleteFace(clone.face.faceId).catch((e) => problems.push(`face: ${e.message}`));
  await store.remove(clone.id);
  res.json({ ok: true, problems });
});

// Session token for the browser's Simli client (the API key never leaves the server).
app.post("/api/clones/:id/session", async (req, res) => {
  let clone = await store.get(req.params.id);
  if (!clone) return res.status(404).json({ error: "Not found" });
  if (!config.hasSimli) return res.json({ mode: "voice-only" });
  clone = await refreshFace(clone);
  const usingOwnFace = clone.face?.status === "completed" && clone.face.faceId;
  const faceId = usingOwnFace ? clone.face.faceId : clone.standInFaceId;
  try {
    const token = await simli.createSessionToken({ faceId });
    res.json({ mode: "avatar", session_token: token.session_token, faceId, usingOwnFace: Boolean(usingOwnFace) });
  } catch (err) {
    console.error("simli token failed", err);
    res.json({ mode: "voice-only", warning: `Avatar unavailable: ${friendlyError(err)}` });
  }
});

// Greeting: the AI version says hello first, so the call opens naturally.
app.post("/api/clones/:id/greet", async (req, res) => {
  const clone = await store.get(req.params.id);
  if (!clone) return res.status(404).json({ error: "Not found" });
  await respond(res, clone, [], null, req);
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
  await respond(res, clone, sanitizeHistory(history), req.file, req);
});

async function respond(res, clone, history, audioFile, req) {
  res.status(200);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  const send = (obj) => res.write(JSON.stringify(obj) + "\n");

  const abort = new AbortController();
  req.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });

  try {
    if (!config.hasAnthropic) throw new Error("ANTHROPIC_API_KEY is not set on the server.");
    if (!config.hasEleven) throw new Error("ELEVENLABS_API_KEY is not set on the server.");

    const messages = [...history];
    if (audioFile) {
      const t0 = Date.now();
      const text = (await eleven.transcribe({ audio: audioFile.buffer, filename: audioFile.originalname || "turn.wav", mimetype: audioFile.mimetype, signal: abort.signal })).trim();
      send({ type: "transcript", text, ms: Date.now() - t0 });
      if (!text || /^\(.*\)$/.test(text)) {
        send({ type: "done", empty: true });
        return res.end();
      }
      messages.push({ role: "user", content: text });
    } else {
      messages.push({ role: "user", content: GREETING_CUE });
    }

    // Speak sentence by sentence: each sentence's TTS starts as soon as Claude finishes it,
    // and audio is sent strictly in order.
    const audioQueue = new SpeechQueue(clone.voiceId, send, abort.signal);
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
    send({ type: "done", reply: reply.trim(), userText: audioFile ? messages[messages.length - 1].content : null });
  } catch (err) {
    if (abort.signal.aborted) return res.end();
    console.error("turn failed", err);
    send({ type: "error", error: friendlyError(err) });
  }
  res.end();
}

// Runs TTS requests concurrently but emits their audio strictly in sentence order.
class SpeechQueue {
  constructor(voiceId, send, signal) {
    this.voiceId = voiceId;
    this.send = send;
    this.signal = signal;
    this.chain = Promise.resolve();
  }
  say(text) {
    const clean = text.replace(/\*+/g, "").trim();
    if (!clean) return;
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
        while (chunks.length) this.send({ type: "audio", pcm: chunks.shift().toString("base64") });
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
async function refreshFace(clone) {
  const f = clone.face;
  if (!config.hasSimli || !f?.faceId || !["pending", "processing"].includes(f.status)) return clone;
  if (f.checkedAt && Date.now() - Date.parse(f.checkedAt) < 30_000) return clone;
  try {
    const s = await simli.generationStatus(f.faceId);
    const gen = (s.generations || []).find((g) => g.face_id === f.faceId) || s;
    clone.face = { ...f, status: gen.status === "not_found" ? f.status : gen.status, queuePosition: gen.queue_position ?? null, checkedAt: new Date().toISOString() };
    await store.update(clone);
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
    createdAt: c.createdAt,
    photoUrl: `/api/clones/${c.id}/photo`,
  };
}

function friendlyError(err) {
  if (err instanceof Anthropic.AuthenticationError) return "The Anthropic API key was rejected.";
  if (err instanceof Anthropic.RateLimitError) return "Claude is rate limited right now. Try again in a moment.";
  if (err instanceof Anthropic.APIError) return `Claude error ${err.status}: ${err.message}`;
  return String(err?.message || err);
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`TogetherMore clone demo on http://localhost:${PORT}`);
  console.log(`  Claude: ${config.hasAnthropic ? MODEL : "MISSING ANTHROPIC_API_KEY"}`);
  console.log(`  ElevenLabs: ${config.hasEleven ? "ok" : "MISSING ELEVENLABS_API_KEY"}`);
  console.log(`  Simli: ${config.hasSimli ? "ok" : "not set (voice-only mode)"}`);
  console.log(`  Data: ${DATA_DIR}${DEMO_PASSWORD ? " | password protected" : ""}`);
});
