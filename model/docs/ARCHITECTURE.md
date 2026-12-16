# TMAvatar architecture

TMAvatar turns **one photo** (optionally plus the short video the app already records for the voice clone) and a
**stream of speech audio** into a live talking-head video, fast enough for a real-time call. It is built to replace
Simli / Tavus / Anam in `app/` with a model we own.

```
                    once per person                                   every 320 ms during a call
 photo ──► crop ──► Appearance encoder ──► 3D feature volume ─┐
                    Motion extractor   ──► source keypoints   ─┤
 capture video ───► Motion extractor   ──► style reference    │       speech PCM (16 kHz) ──► log-mel ──► audio encoder
                                                               │                                            │
                                                               │   style / emotion / head controls ─► Animator (causal
                                                               │                                      flow-matching DiT,
                                                               │                                      KV cache) ──► motion
                                                               ▼                                                    │
                                                         Renderer: keypoint warp + SPADE generator ◄────────────────┘
                                                               │
                                                               ▼
                                                    512×512 frames @ 25 fps + the same audio, frame-aligned
```

The model is **two stages joined by a compact motion space**, the design behind the strongest published systems of
this kind (VASA-1, LivePortrait, Ditto, MegaPortraits-style renderers). Splitting it this way is what makes it
real-time and one-shot at the same time:

* **Stage A, the renderer**, learns *how a face moves and looks*. It is trained by self-reenactment on video
  (drive frame *j* of a clip from frame *i* of the same clip), so it needs no labels and generalises to any new face
  from a single photo. No per-person training is needed (the "about 4 hours" step in Simli's flow disappears); an
  optional few-minute fine-tune on the capture video sharpens identity details (`tmavatar.train.personalize`).
* **Stage B, the animator**, learns *what motion goes with this audio* in Stage A's motion space: about a hundred
  numbers per frame instead of 786k pixels. That is why it can afford a strong generative model and still run
  ahead of real time.

## Motion space (`tmavatar/motion/representation.py`)

One frame is a flat vector `[pose(3) | translation(2) | scale(1) | expression offsets (3K) | expression latent (E)]`
(base: K = 21 keypoints, E = 32, so 101 numbers).

* **Implicit 3D keypoints** (face-vid2vid / LivePortrait style): each person has canonical keypoints `kp_c` (from the
  photo); a frame is `s · (kp_c Rᵀ + δ) + t`, with rotation `R` from Euler angles, expression offsets `δ`, scale `s`
  and translation `t`. Head pose is explicit, so it can be controlled, damped or locked at runtime.
* **Holistic expression latent `z`**: keypoints cannot describe the inside of the mouth, teeth, tongue, wrinkles or
  eye detail. `z` is a learned 32-d code the generator consumes through adaptive normalisation, so the renderer can
  draw what the keypoints cannot (the VASA-1 insight: a disentangled *holistic* latent, not only geometry).
* Everything is standardised per dimension with statistics from the training set (`MotionNormalizer`), which every
  Stage B checkpoint carries.

## Stage A: renderer (`tmavatar/render/`)

| Module | What it does |
|---|---|
| `AppearanceEncoder` | Photo (256 px) → 3D feature volume (32 ch × 16 depth × 64 × 64). Computed once per identity and cached. |
| `MotionExtractor` | Image → pose (66-bin classification + regression, as in Hopenet/LivePortrait), translation, scale, expression offsets, canonical keypoints, and `z`. Used on the photo, on training video, and to build style references. |
| `DenseMotion` | From source and driving keypoints: sparse motions + a 3D hourglass that predicts per-keypoint masks and an occlusion map, giving a dense 3D flow. |
| `warp_volume` | Warps the feature volume with that flow (trilinear `grid_sample`). |
| `Generator` | Collapses depth, modulates with `z` (AdaGN residual blocks), then upsamples to 512 px with SPADE blocks conditioned on the warped features: the output resolution is decoupled from the 256 px encoders. |

Training (`tmavatar/train/train_renderer.py`): self-reenactment with perceptual (VGG19, multi-scale), L1, **mouth
and eye region** losses (weighted up: these are where people look), multi-scale hinge GAN with feature matching,
equivariance (keypoints follow random warps), keypoint priors, head-pose supervision from the face tracker, a
**cycle/disentanglement loss** (motion re-extracted from the output must match the drive), and a **cross-identity
adversarial term** (drive person A with B's motion; only the discriminator can judge it, which stops identity
leaking through the motion code).

## Stage B0: lip-sync expert (`tmavatar/motion/sync.py`)

A small contrastive model (InfoNCE) that scores whether 200 ms of expression motion matches 200 ms of audio, with
**time-shifted hard negatives** (the same clip's audio 3 to 15 frames off) so it learns timing, not "is someone
talking". It is trained once and frozen, then used three ways:

1. as a loss on the animator's predicted clean motion,
2. as an evaluation metric (offset and confidence, like SyncNet's LSE-C/D but in motion space), and
3. to clean training data (`tmavatar.eval.sync_filter`): correct small audio/video offsets, drop dubbed and
   off-screen-speaker clips.

## Stage B: animator (`tmavatar/motion/animator.py`, `stream.py`, `objective.py`)

A **block-causal diffusion transformer trained with flow matching (rectified flow)**, one token per video frame,
generating **chunks of 8 frames (320 ms)** autoregressively with a KV cache.

* **Audio**: 16 kHz → 80-bin log-mel with hop 10 ms, so exactly 4 mel frames per 40 ms video frame. The encoder
  sees frames −4…+3 around each video frame (160 ms back, 120 ms lookahead for coarticulation: lips move before the
  sound). Features are computed on the raw sample timeline with fixed context, so **streaming output equals offline
  output** bit for bit (tested).
* **Prefix tokens** (always visible): source state (the photo's motion), 4 **style tokens** from a reference motion
  clip of the person (their capture video: how *they* nod, smile, blink), and controls: emotion (8 classes plus
  intensity), head-motion intensity, gaze. Any control can be "unknown"; the model then infers it from audio and style.
* **Partner audio** (optional): the other person's speech, so the avatar can react while listening (nods,
  attentive expressions) instead of freezing.
* **Blocks**: pre-norm transformer with adaLN-Zero conditioning on the flow time τ, RMS-normed Q/K, and a learned
  **relative position bias** (no absolute positions), so calls of any length behave like training windows.
* **Training trick ("clean + noisy streams")**: each training window is fed twice: a clean copy (what the cache will
  hold at inference) and a noised copy (what is being generated). The attention mask lets noisy chunk *k* see clean
  chunks < *k* and itself, and the clean stream see only clean past. One forward pass trains every chunk of the window
  exactly as it will be sampled, with no train/test mismatch.
* **Robustness**: noise on the clean context (fights exposure bias over long calls), windows that start from a frozen
  "photo" context (the first chunk of a call), and conditioning dropout for classifier-free guidance.
* **Losses**: flow-matching velocity loss (logit-normal τ per chunk), velocity/smoothness loss, and the frozen sync
  expert on the predicted clean motion (speech windows only).
* **Sampling**: 6 Euler steps per chunk (optional audio CFG); the clean chunk is then committed to the KV cache.
  The cache keeps the last 8 chunks (2.56 s) plus the prefix, so cost per chunk is constant for the whole call.

## Runtime (`tmavatar/runtime/`)

* `AvatarEngine` holds the models (one per GPU, shared by sessions; batched where it matters), creates identities,
  and renders.
* `StreamingSession` keeps an **audio timeline** (speech and partner tracks), a **playhead** and a **generated
  cursor**. A worker generates ahead of the playhead; frames come out with their exact 40 ms of audio, so audio and
  video cannot drift.
  * **Barge-in** (`clear()`): speech after the playhead is dropped and generation **rolls back** to a few safety
    frames past the playhead by truncating the KV cache, so the face stops talking within ~120 ms, with no pop.
  * **Late speech**: when TTS audio arrives for frames that were already generated as idle, they are regenerated the
    same way.
  * **Silence**: the model keeps generating listening/idle motion (blinks, breathing, small nods, reactions to the
    partner's voice). It never freezes.
  * **Framing lock** and pose clamps keep the head where the photo had it on long calls; head motion can be scaled.
* `Watermarker`: an invisible keyed pattern added to every frame (detectable with the key), so our output can be
  identified as synthetic.

## Serving (`tmavatar/serve/`, `client/`)

* FastAPI server: identities (`POST /v1/identities` with a photo and optional video), sessions
  (`POST /v1/sessions` → short-lived HMAC session token), and two transports:
  * **WebRTC** (aiortc): VP8 video + Opus audio tracks; speech goes in over a data channel. Best for real networks.
  * **WebSocket** fallback: one binary packet per frame (header, 40 ms of PCM16, JPEG). The browser client schedules
    audio on the Web Audio clock and draws each frame when its audio plays, so lip sync survives jitter.
* `client/tmavatar-client.js` mirrors the Simli client's surface (`start`, `sendAudioData`, `ClearBuffer`, `stop`,
  `speaking` / `silent` / `stop` / `error` events), so the app can swap providers with a few lines.

## Why this design (and not the alternatives)

| Alternative | Why not (for this product) |
|---|---|
| Pixel-space video diffusion (EMO, Hallo, OmniHuman class) | Beautiful offline, but seconds per frame on big GPUs; not interactive. |
| NeRF / 3D Gaussian per-person avatars | Need minutes of multi-view video and per-person training; the app has one photo plus a phone clip. |
| 2D lip-inpainting (Wav2Lip class) | Only moves the mouth on an existing video; no head motion, expression, or listening behaviour, and blurry mouths. |
| One network audio → pixels | Entangles identity with motion; hard to control, hard to keep real-time. |

The motion-latent design keeps every hard problem in the cheapest place: identity in a one-time encoding, motion in
a ~100-d stream, and pixels in a single feed-forward renderer pass per frame.

## Latency budget (base config, per stream)

| Step | Budget |
|---|---|
| Audio needed before the first chunk | 8 frames + 3 lookahead = 440 ms of *audio* (streaming TTS delivers this faster than real time, typically a few hundred ms after its first byte); the `fast` config halves it (chunk 4) |
| Animator, one 8-frame chunk (6 steps) | target < 25 ms on one modern GPU |
| Renderer, per frame at 512 px | target < 15 ms (batched across streams) |
| Safety frames between playhead and generation | 3 frames (120 ms) |

Measure on target hardware with `scripts/benchmark.py --config configs/base.yaml --device cuda --streams 1 4 8`.
