// Simli REST calls (https://docs.simli.com). Auth header: x-simli-api-key.
const BASE = "https://api.simli.ai";

// Preset Trinity-2 faces (https://docs.simli.com/api-reference/preset-faces), used as a stand-in
// while the person's own face is being generated (Simli says this usually takes about 4 hours).
export const STAND_IN_FACES = [
  { id: "1d032d8b-0cff-4156-9f0d-f001f0738d9c", name: "Margaret" },
  { id: "9fcd5739-bf66-49a5-b525-d02d7f0bc2fc", name: "Hank" },
  { id: "14c60d62-6ebf-424d-b626-1f4f91c33b04", name: "Anna" },
  { id: "a36d66df-a23d-4569-996b-d0e990019857", name: "Lukas" },
  { id: "f735e62c-dce7-4c0b-8e85-1c7e21774c45", name: "Sara" },
  { id: "03ce3ee8-db97-4150-a333-8f643d48fee9", name: "Daniel" },
];

function headers(extra = {}) {
  return { "x-simli-api-key": process.env.SIMLI_API_KEY, ...extra };
}

async function check(res, what) {
  if (res.ok) return res;
  const text = await res.text().catch(() => "");
  let msg = text;
  try {
    const j = JSON.parse(text);
    msg = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail || j);
  } catch {}
  throw new Error(`Simli ${what} failed (${res.status}): ${String(msg).slice(0, 300)}`);
}

// POST /faces/trinity — enqueue a Trinity-2 face from one photo (framed server-side, ~25s extra).
// Returns { face_id, message, dispatch_after?, warnings }.
export async function startFaceGeneration({ image, filename, mimetype, faceName }) {
  const form = new FormData();
  form.append("image", new Blob([image], { type: mimetype }), filename);
  const url = `${BASE}/faces/trinity?face_name=${encodeURIComponent(faceName)}`;
  const res = await check(await fetch(url, { method: "POST", headers: headers(), body: form }), "face generation");
  return res.json();
}

// GET /faces/trinity/generation_status?face_id=
export async function generationStatus(faceId) {
  const res = await check(await fetch(`${BASE}/faces/trinity/generation_status?face_id=${encodeURIComponent(faceId)}`, { headers: headers() }), "face status");
  return res.json();
}

export async function deleteFace(faceId) {
  await check(await fetch(`${BASE}/faces/trinity/${encodeURIComponent(faceId)}`, { method: "DELETE", headers: headers() }), "delete face");
}

// POST /compose/token — short-lived session token for the browser client.
export async function createSessionToken({ faceId }) {
  const res = await check(
    await fetch(`${BASE}/compose/token`, {
      method: "POST",
      headers: headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ faceId, handleSilence: true, maxSessionLength: 900, maxIdleTime: 180 }),
    }),
    "session token",
  );
  return res.json();
}
