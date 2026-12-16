// ElevenLabs REST calls (https://elevenlabs.io/docs/api-reference).
const BASE = process.env.ELEVENLABS_BASE_URL || "https://api.elevenlabs.io";
const TTS_MODEL = process.env.ELEVENLABS_TTS_MODEL || "eleven_flash_v2_5"; // lowest-latency TTS model
const STT_MODEL = process.env.ELEVENLABS_STT_MODEL || "scribe_v3";

function headers(extra = {}) {
  return { "xi-api-key": process.env.ELEVENLABS_API_KEY, ...extra };
}

async function check(res, what) {
  if (res.ok) return res;
  let detail = "";
  try {
    const body = await res.json();
    detail = body?.detail?.message || body?.detail?.[0]?.msg || JSON.stringify(body.detail || body);
  } catch {
    detail = await res.text().catch(() => "");
  }
  throw new Error(`ElevenLabs ${what} failed (${res.status}): ${String(detail).slice(0, 300)}`);
}

// POST /v1/voices/add — Instant Voice Clone. Returns { voice_id, requires_verification }.
export async function createVoiceClone({ name, description, audio, filename, mimetype }) {
  const form = new FormData();
  form.append("name", name);
  form.append("description", description);
  form.append("remove_background_noise", "true");
  form.append("files", new Blob([audio], { type: mimetype }), filename);
  const res = await check(await fetch(`${BASE}/v1/voices/add`, { method: "POST", headers: headers(), body: form }), "voice clone");
  return res.json();
}

export async function deleteVoice(voiceId) {
  await check(await fetch(`${BASE}/v1/voices/${encodeURIComponent(voiceId)}`, { method: "DELETE", headers: headers() }), "delete voice");
}

// POST /v1/speech-to-text — batch transcription of one recorded turn.
export async function transcribe({ audio, filename, mimetype, signal }) {
  const form = new FormData();
  form.append("model_id", STT_MODEL);
  form.append("tag_audio_events", "false");
  form.append("file", new Blob([audio], { type: mimetype || "audio/wav" }), filename);
  const res = await check(await fetch(`${BASE}/v1/speech-to-text`, { method: "POST", headers: headers(), body: form, signal }), "transcription");
  const body = await res.json();
  return body.text || "";
}

// POST /v1/text-to-speech/{voice_id}/stream?output_format=pcm_16000
// Yields raw little-endian 16-bit PCM, 16 kHz mono — what Simli's sendAudioData expects.
// Chunks are kept to an even number of bytes so no sample is split.
export async function* streamSpeech({ voiceId, text, signal }) {
  const url = `${BASE}/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=pcm_16000`;
  const res = await check(
    await fetch(url, {
      method: "POST",
      headers: headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ text, model_id: TTS_MODEL }),
      signal,
    }),
    "speech",
  );
  let carry = null;
  for await (const chunk of res.body) {
    let buf = Buffer.from(chunk);
    if (carry) {
      buf = Buffer.concat([carry, buf]);
      carry = null;
    }
    if (buf.length % 2) {
      carry = buf.subarray(buf.length - 1);
      buf = buf.subarray(0, buf.length - 1);
    }
    if (buf.length) yield buf;
  }
}
