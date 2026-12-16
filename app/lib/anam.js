// Anam REST calls (https://anam.ai/docs). Auth: Authorization: Bearer <key>.
//
// Anam makes a Cara-4 avatar from one still image in about a minute, with no watermark. We use it
// in "audio passthrough" mode: the browser feeds it our ElevenLabs audio and it lip-syncs.
const BASE = process.env.ANAM_BASE_URL || "https://api.anam.ai";
export const AVATAR_MODEL = process.env.ANAM_AVATAR_MODEL || "cara-4.1-express";

function auth(extra = {}) {
  return { Authorization: `Bearer ${process.env.ANAM_API_KEY}`, ...extra };
}

async function check(res, what) {
  if (res.ok) return res;
  const text = await res.text().catch(() => "");
  let msg = text;
  try {
    const j = JSON.parse(text);
    msg = j.summary || j.error || j.message || text;
  } catch {}
  const err = new Error(`Anam ${what} failed (${res.status}): ${String(msg).slice(0, 300)}`);
  err.status = res.status;
  throw err;
}

// POST /v1/avatars (multipart) — returns the Avatar ({ id, imageUrl, ... }).
export async function createAvatar({ name, image, mimetype = "image/jpeg", filename = "face.jpg" }) {
  const form = new FormData();
  form.append("displayName", name.slice(0, 50).padEnd(3, "."));
  form.append("imageFile", new Blob([image], { type: mimetype }), filename);
  form.append("avatarModel", AVATAR_MODEL);
  const res = await check(await fetch(`${BASE}/v1/avatars`, { method: "POST", headers: auth(), body: form }), "create avatar");
  return res.json();
}

export async function deleteAvatar(avatarId) {
  await check(await fetch(`${BASE}/v1/avatars/${encodeURIComponent(avatarId)}?hard=true`, { method: "DELETE", headers: auth() }), "delete avatar");
}

// POST /v1/auth/session-token — short-lived token for the browser SDK, bound to this avatar in
// audio-passthrough mode (no Anam voice, LLM or microphone).
export async function createSessionToken({ avatarId }) {
  const res = await check(
    await fetch(`${BASE}/v1/auth/session-token`, {
      method: "POST",
      headers: auth({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        expiresInSeconds: 300,
        personaConfig: { avatarId, avatarModel: AVATAR_MODEL, enableAudioPassthrough: true },
      }),
    }),
    "session token",
  );
  return res.json(); // { sessionToken }
}
