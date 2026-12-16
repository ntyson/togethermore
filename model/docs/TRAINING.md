# Training TMAvatar

The code for every stage is complete and tested, runs multi-process with `torchrun` (DDP; smoke-tested with two CPU
processes over gloo, NCCL is used on GPUs), and a toy run on synthetic data shows the stages train end to end
(`scripts/toy_train.sh`). **Production quality needs real video data and
GPU time.** This document is the plan.

## 1. Data

### What we need

Talking-head video: one person facing the camera, speaking, with their own voice in sync. Quality matters more than
quantity, but diversity matters most (ages, skin tones, face shapes, glasses, beards, lighting, cameras, languages).

| Tier | Amount | Purpose |
|---|---|---|
| Minimum viable | ~300 h, ~5k people | Renderer generalises to new faces; acceptable lip sync |
| Target v1 | 1,000–2,000 h, 10k+ people | Competitive with commercial providers |
| Fine-tuning set | 20–50 h, studio quality, 4K, close mics | Sharp teeth/mouth interior, final polish (train the last 10% of steps on it) |
| Conversational set | 50–200 h of two-person calls, separate audio tracks | Listening behaviour (partner audio) |

The app is for elderly people and their families, so **older faces must be well represented** (wrinkles, dentures,
slower speech). Public talking-head sets skew young.

### Sources and licensing (read before downloading anything)

* Public research sets (VoxCeleb2, HDTF, CelebV-HQ, MEAD, TalkingHead-1KH, ...) are widely used in papers. Most are
  distributed as links to YouTube videos or under research-only terms, and **the videos themselves remain owned by
  their creators**. Have counsel review each licence before any use in a commercial model; assume "no" for
  research-only sets.
* **Commissioned recordings** (paid participants, explicit model-training consent, a release that covers synthetic
  likeness) are the clean path for a product whose whole purpose is likeness. A few thousand people × 10–20 minutes
  each, recorded remotely on their own phones and webcams, also matches our real input distribution.
* **Licensed stock footage** of people talking to camera.
* **App data**: the photo and voice clip users already provide, used for training **only** with explicit, separate,
  revocable consent, and never for anyone who did not consent (check the consent text in `app/` with counsel).

### Preprocessing (`tmavatar/data/preprocess.py`)

```bash
pip install -e ".[data]"   # mediapipe, av, scipy; ffmpeg must be on PATH
python -m tmavatar.data.preprocess --videos '/raw/**/*.mp4' --out /datasets/v1_clips --crop-size 512 \
  --landmarker face_landmarker.task --workers 32
```

Per video: decode at 25 fps, extract 16 kHz mono audio, detect the face on every frame (MediaPipe Face Landmarker),
split at scene cuts / lost faces / drift, and write each segment as a clip with one fixed square crop (2.2× the face,
shifted up for hair and shoulders), plus per-frame mouth/eye boxes and head pose. Too short, too small, or blurry
clips are dropped. Output layout: `clip/frames/000000.jpg…`, `clip/audio.wav`, `clip/meta.json`, `index.json`.

**Check the head-pose signs once on real data** (`MediaPipeDetector` converts the facial transformation matrix to
pitch/yaw/roll with signs `(1, -1, -1)`): render a few frames with their pose labels and confirm that "yaw > 0"
means the same direction as the renderer's convention (`tmavatar/render/geometry.py`). A sign error does not crash
anything; it silently weakens the pose loss.

## 2. Stages

Run them in order. Every stage writes self-describing checkpoints (config included) and resumes with `--resume`.

```bash
CFG=configs/base.yaml; D=/datasets/v1_clips

# A. renderer (the long one)
torchrun --nproc_per_node 8 -m tmavatar.train.train_renderer --config $CFG --data $D --out runs/renderer \
  --steps 400000 --batch 8 --lr 2e-4 --gan-start 50000 --perceptual vgg
# then a fine-tune on the studio set at higher weight on mouth/eyes:
torchrun --nproc_per_node 8 -m tmavatar.train.train_renderer --config $CFG --data /datasets/studio --out runs/renderer_ft \
  --init runs/renderer/renderer.pt --steps 40000 --lr 5e-5 --gan-start 0 --weights mouth=4,eye=1

# motion for every clip + normaliser
python -m tmavatar.train.extract_motion --renderer runs/renderer_ft/renderer.pt --data $D --out runs/motion

# B0. lip-sync expert, then clean the data with it, then retrain it on clean data
torchrun --nproc_per_node 8 -m tmavatar.train.train_sync --normalizer runs/motion/normalizer.pt --data $D --out runs/sync --steps 60000
python -m tmavatar.eval.sync_filter --sync runs/sync/sync.pt --data $D
torchrun --nproc_per_node 8 -m tmavatar.train.train_sync --normalizer runs/motion/normalizer.pt --data $D --out runs/sync2 --steps 60000

# B. animator
torchrun --nproc_per_node 8 -m tmavatar.train.train_animator --normalizer runs/motion/normalizer.pt --sync runs/sync2/sync.pt \
  --data $D --out runs/animator --steps 300000 --batch 32 --lr 2e-4
```

Step counts are starting points; stop on the evaluation metrics below, not on the step count. The `large` config
(512 px encoders, 32 keypoints, a 768-wide 16-layer animator) is the "best quality" setting for when the `base`
model is working; `fast` is for cheaper GPUs and lower latency.

### Compute estimate (planning numbers, not measurements)

Published renderers of this class are trained for roughly one to two weeks on 8 A100-class GPUs; the animator is a
fraction of that because it works on ~100-d motion, not pixels.

| Stage | base config, 8 × H100 | Notes |
|---|---|---|
| Renderer | 7–12 days | dominated by the 512 px generator + VGG + discriminator |
| Motion extraction | hours | embarrassingly parallel |
| Sync expert (×2) | < 1 day | tiny model |
| Animator | 2–4 days | |

At typical cloud prices that is about **2,500–4,000 GPU-hours per full run**; budget 3–4 runs for ablations and
fixes before v1 (order of $25k–60k of compute), plus data costs. Measure the real throughput in the first hour of
each stage and re-plan.

## 3. Evaluation

Track these per checkpoint on a held-out set of people never seen in training:

| What | Metric | Tool |
|---|---|---|
| Lip sync | motion-space offset (should be 0) and confidence | `tmavatar.eval.sync_metrics` |
| Lip sync (community standard) | SyncNet LSE-C / LSE-D on rendered video | external SyncNet |
| Identity | ArcFace cosine between photo and frames (CSIM) | external face recognition model |
| Image quality | FID, FVD; PSNR/SSIM/LPIPS on self-reenactment | `tmavatar.eval.psnr/ssim`, external LPIPS/FVD |
| Liveliness | pose/expression variance and jerk vs real video | `tmavatar.eval.motion_stats` |
| Latency | time to first frame, per-chunk compute, real-time factor at N streams | `scripts/benchmark.py`, session `stats` |
| What people prefer | blind A/B vs the current provider on the same photo + audio | a small human study per release |

The last row decides releases. Metrics only catch regressions.

`scripts/toy_eval.py` shows the full evaluation loop on synthetic data: identities never seen in training, driven
by their own audio through the live streaming session, with pixel-level and motion-space lip-sync scores against
ground truth and against a mismatched-audio baseline.

## 4. Personalisation (optional, per person)

```bash
python -m tmavatar.train.personalize --renderer runs/renderer_ft/renderer.pt --identity /data/identities/<id>/identity.pt \
  --video capture.mp4 --steps 1500
```

Fine-tunes the appearance encoder, dense motion and generator on the person's capture video (the motion extractor
stays frozen, so the animator's motion space is unchanged) and stores the tuned weights (fp16) in the identity. A
few minutes on one GPU; the server picks them up automatically. Zero-shot quality is the default; this is the
upgrade path for people who use the app a lot.

## 5. Safety and consent

* Every rendered frame carries an invisible keyed watermark (`tmavatar/runtime/watermark.py`; keep the key secret).
* Identities can only be created through the API key–protected server; sessions use short-lived tokens.
* Keep the app's consent capture, and record which identities were personalised from which video.
* Do not train on anyone's likeness without consent that covers model training.
