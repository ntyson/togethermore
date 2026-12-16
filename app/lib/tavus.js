// Tavus REST calls (https://docs.tavus.io). Auth header: x-api-key.
//
// We use Tavus as a renderer only ("echo" pipeline): Claude writes the words, ElevenLabs speaks them
// in the cloned voice, and our server streams that audio to Tavus, which lip-syncs the person's
// Phoenix-4.5 face to it. So the voice and personality are identical whichever face is on screen.
const BASE = process.env.TAVUS_BASE_URL || "https://tavusapi.com";

function headers(extra = {}) {
  return { "x-api-key": process.env.TAVUS_API_KEY, ...extra };
}

async function call(method, path, body, what) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: headers(body ? { "Content-Type": "application/json" } : {}),
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000), // never let a stuck request hang a call
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let msg = text;
    try {
      const j = JSON.parse(text);
      msg = j.message || j.error || text;
    } catch {}
    const err = new Error(`Tavus ${what} failed (${res.status}): ${String(msg).slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

// POST /v2/faces — Phoenix-4.5 from a training video. A watermarked zero-shot preview is usable
// within minutes; background tuning then takes a few hours and removes the watermark.
export function createFace({ name, videoUrl }) {
  return call("POST", "/v2/faces", { face_name: name, model_name: "phoenix-4.5", train_video_url: videoUrl }, "create face");
}

// GET /v2/faces/{id} — { status: started|completed|error, finetune_status: null|training|completed|error, ... }
export function getFace(faceId) {
  return call("GET", `/v2/faces/${encodeURIComponent(faceId)}`, null, "face status");
}

export function deleteFace(faceId) {
  return call("DELETE", `/v2/faces/${encodeURIComponent(faceId)}`, null, "delete face");
}

// An echo-mode PAL: no Tavus STT/LLM/TTS, it just renders the face speaking the audio we send.
//
// Tavus still won't start a conversation unless the PAL's voice is ready, even though in echo mode
// that voice is never heard. A face trained from video gets a default voice cloned from the video,
// which takes a while to provision ("Voice '...' has no ready clone on any provider yet"). So the
// PAL names a ready Tavus catalog voice instead; our ElevenLabs audio is what actually plays.
export async function createEchoPal({ name, faceId }) {
  const voiceId = await readyCatalogVoice();
  const body = { pal_name: name, pipeline_mode: "echo", default_face_id: faceId };
  if (voiceId) body.layers = { tts: { voice_id: voiceId } };
  return call("POST", "/v2/pals", body, "create PAL");
}

// The first ready voice in the Tavus catalog (GET /v2/voices?source=system), cached.
let catalogVoice = null;
export async function readyCatalogVoice() {
  if (catalogVoice) return catalogVoice;
  try {
    const list = await call("GET", "/v2/voices?source=system&limit=100", null, "list voices");
    const ready = (list.data || []).find((v) => v.voice_id && v.status === "completed");
    catalogVoice = ready?.voice_id || null;
  } catch (err) {
    console.warn(err.message);
  }
  return catalogVoice;
}

// The error Tavus gives when a PAL's voice isn't provisioned yet.
export function isVoiceNotReady(err) {
  return err?.status === 400 && /no ready clone|voice .* (not ready|provision)/i.test(err.message);
}

export function deletePal(palId) {
  return call("DELETE", `/v2/pals/${encodeURIComponent(palId)}`, null, "delete PAL");
}

// POST /v2/conversations — returns { conversation_id, conversation_url, ... } (a Daily room).
export function createConversation({ palId, faceId, name }) {
  return call(
    "POST",
    "/v2/conversations",
    {
      pal_id: palId,
      face_id: faceId,
      conversation_name: name,
      properties: { max_call_duration: 900, participant_left_timeout: 10, participant_absent_timeout: 120 },
    },
    "create conversation",
  );
}

export function endConversation(conversationId) {
  return call("POST", `/v2/conversations/${encodeURIComponent(conversationId)}/end`, null, "end conversation");
}

export function sendAppMessage(conversationId, message) {
  return call("POST", `/v2/conversations/${encodeURIComponent(conversationId)}/send-app-message`, message, "send app message");
}

// Streams one spoken reply into a live echo conversation, in order. Chunks are coalesced so we stay
// well under the 64 KB body limit and 120 requests/minute; the final chunk carries done: true.
const SAMPLE_RATE = 16000;
const FIRST_CHUNK_BYTES = SAMPLE_RATE * 2 * 0.5; // send the first half-second quickly
const CHUNK_BYTES = SAMPLE_RATE * 2 * 1; // then about a second per request (~43 KB base64)
const HOLD_BYTES = SAMPLE_RATE * 2 * 0.1; // even, so 16-bit samples are never split

export class EchoStream {
  constructor(conversationId, inferenceId) {
    this.conversationId = conversationId;
    this.inferenceId = inferenceId;
    this.buffer = [];
    this.bytes = 0;
    this.sent = 0;
    this.chain = Promise.resolve();
    this.failed = null;
  }
  push(pcm) {
    this.buffer.push(pcm);
    this.bytes += pcm.length;
    if (this.bytes >= (this.sent ? CHUNK_BYTES : FIRST_CHUNK_BYTES)) this.flush(false);
  }
  flush(done) {
    let audio = Buffer.concat(this.buffer);
    // Keep a tenth of a second back so the final (done: true) message always carries real audio.
    const hold = done ? 0 : Math.min(audio.length, HOLD_BYTES);
    this.buffer = hold ? [audio.subarray(audio.length - hold)] : [];
    this.bytes = hold;
    audio = audio.subarray(0, audio.length - hold);
    if (!audio.length && !done) return;
    this.sent++;
    this.chain = this.chain.then(() =>
      this.failed
        ? null
        : sendAppMessage(this.conversationId, {
            message_type: "conversation",
            event_type: "conversation.echo",
            conversation_id: this.conversationId,
            properties: { modality: "audio", audio: audio.toString("base64"), sample_rate: SAMPLE_RATE, inference_id: this.inferenceId, done },
          }).catch((err) => {
            this.failed = err;
          }),
    );
  }
  async end() {
    this.flush(true);
    await this.chain;
    if (this.failed) throw this.failed;
  }
}
