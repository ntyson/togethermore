# TMAvatar: TogetherMore's own real-time avatar model

A talking-head model we own: **one photo + streaming speech audio → a live, lip-synced video of that person**, fast
enough for a conversation. It is built to replace the third-party face providers (Simli today; Tavus, Anam) in `app/`.

* **One-shot**: a new face works from a single photo in seconds; no per-person training (the app's "about 4 hours"
  Simli wait and stand-in faces go away). An optional short fine-tune on the person's video sharpens identity.
* **Real-time streaming**: audio in, frames out in 320 ms chunks, with interruption (barge-in), idle and *listening*
  behaviour (it reacts to the other person's voice), and audio and video locked together frame by frame.
* **Expressive and controllable**: head motion, blinks, emotion (8 classes + intensity), head-motion intensity, gaze,
  and the person's own speaking style taken from a short reference video.
* **Ours end to end**: model code, training code for every stage, data pipeline, evaluation, a GPU server (WebRTC +
  WebSocket), and a browser client with the same surface as the Simli client.
* **Watermarked**: every frame carries an invisible keyed watermark.

## Status (read this first)

| Part | State |
|---|---|
| Model architecture (renderer, sync expert, streaming animator) | Complete, unit-tested (streaming output equals offline output) |
| Training code (all stages, multi-GPU, EMA, resume, personalisation) | Complete; runs end to end on synthetic data |
| Data pipeline (raw video → clips) and sync-based data cleaning | Complete; tested on real encoded video |
| Runtime, server, browser client | Complete; end-to-end WebRTC and WebSocket tests pass |
| **Trained production weights** | **Not yet.** Needs licensed talking-head video and multi-GPU training: see [docs/TRAINING.md](docs/TRAINING.md) |

This container has no GPU and no real video data, so the only weights trained here are a toy model on synthetic
cartoon faces (below). It shows the pipeline learns and plays back in sync on faces it never saw; it says nothing
about photo-real quality. Matching or beating commercial providers is a matter of data and GPU time on this code,
and of measuring against them blind (see the evaluation plan).

## Design in one paragraph

Two stages joined by a compact motion space (the approach behind VASA-1, LivePortrait and Ditto). **Stage A**, a
renderer, encodes the photo once into a 3D feature volume and implicit 3D keypoints, then for each frame warps it
with a dense 3D flow computed from the target motion (head pose, keypoint expression offsets, and a holistic
expression latent for mouth interior, teeth and wrinkles) and draws a 512 px frame with a SPADE generator. **Stage B**,
the animator, is a block-causal flow-matching transformer that generates that ~100-number motion per frame from
streaming audio, conditioned on the photo's state, the person's style and controls, 8 frames at a time with a KV
cache. A contrastive lip-sync expert in motion space supervises lip sync, scores it, and cleans the training data.
Details and the reasoning behind each choice: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quick start

```bash
cd model
python -m venv .venv && . .venv/bin/activate
pip install -e ".[serve,webrtc,dev]"      # add ".[data]" for the video preprocessing pipeline
pytest                                    # about 45 tests; CPU is fine

# toy end-to-end run on synthetic data (CPU, about an hour on 4 cores), then evaluate it
scripts/toy_train.sh runs/toy
python scripts/toy_eval.py runs/toy       # writes runs/toy/eval/{results.json,strip_*.png,*.mp4}

# serve a model (demo page at http://localhost:8000/)
TMAVATAR_RENDERER=runs/toy/renderer/renderer.pt TMAVATAR_ANIMATOR=runs/toy/animator/animator.pt tmavatar-serve

# latency on your hardware (random weights are fine for timing)
python scripts/benchmark.py --config configs/base.yaml --device cuda --streams 1 4 8
```

## Layout

```
configs/            tiny (tests/toy), fast, base (production default), large (best quality)
tmavatar/
  audio/            frame-aligned log-mel (exactly 4 mel frames per video frame) and the local audio encoder
  render/           Stage A: appearance encoder, motion extractor, dense 3D motion + warping, SPADE generator, discriminator
  motion/           motion space, lip-sync expert, the streaming animator, its training objective and KV-cache sampler
  losses/           perceptual, GAN, equivariance / keypoint / pose losses
  data/             raw video -> clips (MediaPipe), training datasets, synthetic talking faces for tests
  train/            one script per stage + motion extraction + per-person personalisation (all torchrun-ready)
  eval/             lip-sync / image / motion metrics, sync-based data filter
  runtime/          engine, identities, streaming sessions (barge-in, rollback, idle/listening), watermark
  serve/            FastAPI server: identities, sessions, WebRTC and WebSocket transports
client/             browser client (drop-in for SimliClient) + demo page
scripts/            toy training/eval, benchmark
docs/               ARCHITECTURE, TRAINING, INTEGRATION
```

## Toy run results

`scripts/toy_train.sh` trains every stage on 96 synthetic clips (48 cartoon identities, 64 px, the `tiny` config:
1.6M-parameter renderer, 1.4M-parameter animator) in under an hour on 4 CPU cores. `scripts/toy_eval.py` then
drives faces with **speech the models never heard**, through the same streaming session the server uses, on two sets:
6 faces never seen in training, and 6 training faces with newly synthesised speech. Synthetic data gives exact ground
truth for how open the mouth should be at every frame.

| Measure (mean over 6 clips) | Unseen faces | Seen faces |
|---|---|---|
| **Animator lip sync**: mouth opening read from the generated motion vs ground truth (correlation) | **0.77** | **0.73** |
| the same readout on motion measured from the real video (reference) | 0.73 | 0.68 |
| the same generated motion against another clip's audio (no-sync baseline) | 0.21 | 0.10 |
| Audio/motion offset found by the lip-sync expert on generated motion | 0 frames on 12 of 12 clips | |
| Lip-sync expert confidence: generated motion (real-video motion) | 0.37 (0.42) | 0.38 (0.38) |
| Renderer self-reconstruction PSNR / SSIM | 22.3 dB / 0.66 | 24.2 dB / 0.71 |
| Mouth opening visible in pixels when rendering the *real* motion (correlation) | 0.03 | 0.10 |
| Real-time factor (compute time / audio time, `tiny`, CPU) | 0.44 | 0.44 |

What it shows:

* **Stage B works.** On unheard audio, the animator's motion opens and closes the mouth at the right moments (lag 0
  on every clip), as accurately as motion measured from the real video, and far above the mismatched-audio baseline.
  Streaming, chunking and the KV cache do not cost sync.
* **The toy renderer is the weak link**, as expected at this scale: it gets the layout, head pose and eyes, but does
  not yet draw the mouth opening even when driven by real motion, and it is blurry on faces it never saw. One-shot
  renderers need thousands of identities and long GPU training; this result is no evidence about production quality
  either way. It is the first thing the real training run fixes (docs/TRAINING.md).

The mouth readout is a ridge-regression probe fitted on the training clips' extracted motion; the evaluation also
writes side-by-side MP4s (real | reconstruction | generated) and image strips to `runs/toy/eval/`.

## Next steps

1. **Data**: secure licensed, consented talking-head video (commissioned recordings are the clean path; older faces
   well represented). Run the preprocessing pipeline.
2. **Train the base model** on 8 GPUs (docs/TRAINING.md has commands and a compute estimate), with held-out-face
   evaluation every checkpoint.
3. **Blind A/B against Simli** on the same photos and audio; iterate on what loses.
4. **Integrate** behind a provider flag ([docs/INTEGRATION.md](docs/INTEGRATION.md)); `app/` needs a few lines on
   each side.
