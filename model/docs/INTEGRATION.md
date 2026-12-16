# Using TMAvatar in the TogetherMore app

Today `app/` uses Simli: the server starts a Trinity-2 face generation from the photo (it takes hours, so a stand-in
face is shown meanwhile), mints a Simli session token per call, and the browser's `SimliClient` lip-syncs the
ElevenLabs 16 kHz PCM16 audio. TMAvatar replaces all three steps, and the person's **own face is ready in seconds**
(no stand-in period).

Nothing in `app/` has been changed yet. This is the plan for the swap, written so that Simli can stay as a fallback
behind a flag until TMAvatar's trained weights beat it in a blind comparison.

## 1. Run the avatar server

It needs a GPU host (one modern GPU serves several concurrent calls; measure with `scripts/benchmark.py`).

```bash
pip install -e ".[serve,webrtc]"
export TMAVATAR_RENDERER=/weights/renderer.pt TMAVATAR_ANIMATOR=/weights/animator.pt
export TMAVATAR_API_KEY=<random secret shared with app/>   TMAVATAR_TOKEN_SECRET=<another random secret>
export TMAVATAR_DATA=/var/lib/tmavatar   # identities are stored here
tmavatar-serve --port 8000
```

| Variable | Meaning |
|---|---|
| `TMAVATAR_RENDERER`, `TMAVATAR_ANIMATOR` | checkpoint paths |
| `TMAVATAR_API_KEY` | required by every REST call (`Authorization: Bearer …`); only `app/server.js` knows it |
| `TMAVATAR_TOKEN_SECRET` | signs short-lived per-session tokens for browsers (random per process if unset) |
| `TMAVATAR_DATA` | identity storage |
| `TMAVATAR_DEVICE` | e.g. `cuda:0` |
| `TMAVATAR_MAX_SESSIONS` | concurrent calls per process |

`GET /` serves a demo page (create an identity from a photo, then talk to it with a file or the microphone).

## 2. Server side (`app/server.js`)

**Create the face when the clone is created** (replaces `simli.startFaceGeneration`). Send the same photo, and the
voice-step recording if it has video (it gives the model the person's own speaking style: nods, smiles, blinks):

```js
// app/lib/tmavatar.js
const BASE = process.env.TMAVATAR_URL; // e.g. https://avatar.internal:8000
const auth = { Authorization: `Bearer ${process.env.TMAVATAR_API_KEY}` };

export async function createIdentity({ photo, mimetype, video }) {
  const form = new FormData();
  form.append("photo", new Blob([photo], { type: mimetype }), "photo.jpg");
  if (video) form.append("video", new Blob([video.buffer], { type: video.mimetype }), "capture.webm");
  const res = await fetch(`${BASE}/v1/identities`, { method: "POST", headers: auth, body: form });
  if (!res.ok) throw new Error(`avatar identity failed (${res.status})`);
  return res.json(); // { id, status: "ready", has_style, ms }
}

export async function createSession(identityId, options = {}) {
  const res = await fetch(`${BASE}/v1/sessions`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ identity_id: identityId, options }),
  });
  if (!res.ok) throw new Error(`avatar session failed (${res.status})`);
  return res.json(); // { session_id, session_token, expires_at, ws_path, webrtc_path, fps, sample_rate, width, height }
}

export const deleteIdentity = (id) => fetch(`${BASE}/v1/identities/${id}`, { method: "DELETE", headers: auth });
```

In the create handler: `face = { provider: "tmavatar", status: "completed", faceId: (await createIdentity(...)).id }`.
In `POST /api/clones/:id/session`: return
`{ mode: "avatar", provider: "tmavatar", serverUrl: process.env.TMAVATAR_PUBLIC_URL, ...await createSession(faceId, { emotion: "happy", emotion_intensity: 0.4, head_intensity: 0.8 }) }`.
In the delete handler: `deleteIdentity(clone.face.faceId)`.

Session options (all optional): `emotion` (`neutral happy sad angry surprised fearful disgusted contempt`),
`emotion_intensity`, `head_intensity` (1 = average talker, 0.6 = calm), `head_motion_scale`, `lock_framing`,
`use_style`, `steps`, `cfg_audio`, `seed`, `safety_frames`, `watermark`. A warm, gentle demeanour
(`happy` at 0.3–0.5, `head_intensity` 0.7–0.9) suits this app.

## 3. Browser side (`app/client/talk.js`)

`client/tmavatar-client.js` (served by the avatar server at `/client/tmavatar-client.js`, or copied into the app's
bundle) has the same surface as `SimliClient`, so the call page changes in one place:

```js
import { TMAvatarClient } from "./tmavatar-client.js";

if (session.mode === "avatar") {
  avatar = session.provider === "tmavatar"
    ? new TMAvatarClient({ serverUrl: session.serverUrl, sessionId: session.session_id, token: session.session_token, videoElement: el.video })
    : new SimliClient(session.session_token, el.video, el.audio, null, LogLevel.ERROR);
  avatar.on("speaking", () => el.stage.classList.add("is-speaking"));
  avatar.on("silent", () => el.stage.classList.remove("is-speaking"));
  avatar.on("stop", () => endCall("The video session ended."));
  avatar.on("error", (d) => console.warn("avatar error", d));
  await avatar.start();
}
// unchanged: avatar.sendAudioData(pcm16Bytes) for each ElevenLabs chunk, avatar.ClearBuffer() on barge-in, avatar.stop()
```

Optional and new: `avatar.sendPartnerAudio(micPcm16Bytes)` while the user talks makes the face *listen* (small nods
and reactions) instead of idling. The app's VAD already has the mic frames; downsample to 16 kHz PCM16.

Transport: `transport: "auto"` (default) tries WebRTC and falls back to WebSocket. Pass `iceServers` (a TURN server)
for users behind strict NATs, as with any WebRTC product.

## 4. Protocol reference (for other clients)

`POST /v1/sessions/{id}/webrtc` with JSON `{ sdp, type, token }` (the client's offer) → `{ sdp, type }` (the
answer). The answer carries a video track (25 fps) and an audio track (Opus). The client opens one ordered data
channel (any label) for input: binary `0x01 + PCM16 16 kHz mono` for speech, `0x02 + PCM16` for the partner's
(user's) voice, JSON text `{"type":"clear"}` to interrupt and `{"type":"close"}` to end. The server sends
`{"type":"speaking"|"silent","frame":n}` back on the same channel.

`WS /v1/sessions/{id}/ws?token=…`: same input messages. Output: a JSON `ready` event, then one binary packet per frame,
`<u8 0x10><u32 frame index><u8 flags (bit0 = speaking)><u16 n samples><PCM16 samples><JPEG>` (little-endian), plus the
JSON events `speaking`, `silent`, `stats` (every 5 s) and `stop`. Play the PCM on an audio clock and show each JPEG when
its audio plays (the bundled client does this).

## 5. Rollout

1. Train the base model (docs/TRAINING.md) and pass the evaluation bar on held-out faces.
2. Deploy the avatar server next to the app; add `TMAVATAR_URL`, `TMAVATAR_PUBLIC_URL`, `TMAVATAR_API_KEY` to the
   app's environment and an `AVATAR_PROVIDER=tmavatar|simli` switch.
3. Blind A/B on internal clones (same photo, same audio). Switch the default when TMAvatar wins.
4. Remove the stand-in-face flow: identities are ready seconds after the photo upload.
