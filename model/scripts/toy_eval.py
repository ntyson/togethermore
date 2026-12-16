#!/usr/bin/env python
"""Evaluate the toy run on held-out identities (never seen in training), driven by their own audio.

    python scripts/toy_eval.py runs/toy            # after scripts/toy_train.sh runs/toy

For every test clip it builds an identity from the first frame only (the "photo"), then

* reconstruction: drives the renderer with motion extracted from the real frames (Stage A quality: PSNR / SSIM),
* talking: feeds the clip's audio through the live streaming session (the same code path as the server) and checks
  lip sync two independent ways:
    1. pixels: how open the rendered mouth is, per frame, against the ground-truth mouth opening that produced the
       audio (synthetic data gives exact ground truth), as a correlation over a small lag search;
    2. motion space: the sync expert's offset and confidence on motion re-extracted from the rendered frames.
  Baselines: the same generated video scored against another clip's audio (no sync), and the real video (ceiling).

Writes <run>/eval/results.json, side-by-side MP4s (real | reconstruction | generated, with audio) and a PNG strip.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import torch
from PIL import Image

from tmavatar import checkpoint as ckpt
from tmavatar.audio.features import LogMel
from tmavatar.config import ModelConfig
from tmavatar.data.datasets import _meta, clip_dir, load_frame, load_index, read_wav
from tmavatar.data.synthetic import INNER_MOUTH
from tmavatar.eval import lagged_corr, motion_stats, psnr, ssim, sync_metrics
from tmavatar.runtime.engine import AvatarEngine


@torch.no_grad()
def extract(renderer, spec, frames: torch.Tensor, batch: int = 64) -> np.ndarray:
    out = [spec.pack(renderer.extract_motion(frames[i : i + batch])).float().cpu().numpy() for i in range(0, len(frames), batch)]
    return np.concatenate(out)


def _box_px(box, h: int, w: int, scale: float):
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    bw, bh = (box[2] - box[0]) * scale / 2, (box[3] - box[1]) * scale / 2
    return int(max(0, (cy - bh) * h)), int(min(h, np.ceil((cy + bh) * h))), int(max(0, (cx - bw) * w)), int(min(w, np.ceil((cx + bw) * w)))


def skin_colour(photo: np.ndarray, box) -> np.ndarray:
    """Median colour of the band between nose and mouth (inside the face whatever the head shape)."""
    h, w = photo.shape[:2]
    bh = box[3] - box[1]
    cx, bw = (box[0] + box[2]) / 2, (box[2] - box[0]) * 0.4
    y0, y1 = int(max(0, (box[1] - 0.6 * bh) * h)), int(max(1, box[1] * h))
    x0, x1 = int(max(0, (cx - bw) * w)), int(min(w, np.ceil((cx + bw) * w)))
    return np.median(photo[y0:y1, x0:x1].reshape(-1, 3).astype(np.float32), axis=0)


def mouth_readout(frames: np.ndarray, box, skin: np.ndarray) -> np.ndarray:
    """How open the mouth looks, per frame. Each mouth-area pixel is unmixed (least squares) into skin + lips + inner
    mouth (lip colour follows the synthetic generator's rule from the skin colour) and the inner-mouth share is averaged.
    Linear in the pixels, so it degrades gracefully on blurry renders, and relative to this identity's colours, so it
    works for every skin tone (on dark skin the lips are close to the inner-mouth colour)."""
    h, w = frames.shape[1:3]
    y0, y1, x0, x1 = _box_px(box, h, w, 1.5)
    reg = frames[:, y0:y1, x0:x1].astype(np.float32) - skin
    lips = np.clip(skin * np.array([0.85, 0.55, 0.6]) + [30, 0, 10], 0, 255)
    basis = np.stack([INNER_MOUTH - skin, lips - skin], axis=1)  # (3, 2)
    coef = reg.reshape(-1, 3) @ np.linalg.pinv(basis).T  # (N, 2)
    return np.clip(coef[:, 0], 0, 1).reshape(len(frames), -1).mean(1)


def to_tensor(frames_u8: np.ndarray) -> torch.Tensor:
    return torch.from_numpy(frames_u8).permute(0, 3, 1, 2).float() / 255.0


def write_video(path: Path, panels: list[np.ndarray], audio: np.ndarray, scale: int = 4) -> bool:
    if shutil.which("ffmpeg") is None:
        return False
    t = min(len(p) for p in panels)
    video = np.concatenate([p[:t] for p in panels], axis=2)
    h, w = video.shape[1:3]
    wav = path.with_suffix(".wav")
    from tmavatar.data.synthetic import write_wav

    write_wav(wav, audio[: t * 640])
    cmd = [
        "ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-r", "25", "-i", "-",
        "-i", str(wav), "-vf", f"scale={w * scale}:{h * scale}:flags=neighbor", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-crf", "18", "-c:a", "aac", "-shortest", str(path),
    ]
    subprocess.run(cmd, input=video.tobytes(), check=True)
    wav.unlink()
    return True


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("run", nargs="?", default="runs/toy")
    ap.add_argument("--test", default=None, help="held-out clips (default <run>/test)")
    ap.add_argument("--max-clips", type=int, default=6)
    ap.add_argument("--steps", type=int, default=None, help="sampling steps (default: config)")
    args = ap.parse_args(argv)
    run = Path(args.run)
    out = run / "eval"
    out.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(0)

    engine = AvatarEngine(run / "renderer" / "renderer.pt", run / "animator" / "animator.pt", device="cpu", watermark_key=None)
    sb = ckpt.load_raw(run / "sync" / "sync.pt")
    scfg = ModelConfig.from_dict(sb["config"])
    expert = ckpt.build_sync(scfg, sb["sync"]).eval()
    snorm = ckpt.build_normalizer(scfg, sb["normalizer"])
    spec = engine.spec
    logmel = LogMel(engine.cfg.audio)
    size = engine.cfg.renderer.output_size

    items = load_index(args.test or run / "test")[: args.max_clips]
    clips = []
    for it in items:
        frames = torch.stack([load_frame(it, i, size) for i in range(it["num_frames"])])
        audio = read_wav(clip_dir(it) / "audio.wav")
        meta = _meta(str(clip_dir(it)))
        gt_mouth = np.asarray(meta["synthetic"]["mouth_open"], dtype=np.float32)
        clips.append(dict(item=it, frames=frames, audio=audio, gt_mouth=gt_mouth, mouth_box=meta["mouth_box"][0]))

    rows = []
    strip = []
    for k, c in enumerate(clips):
        it, frames, audio = c["item"], c["frames"], c["audio"]
        t = len(frames)
        photo = (frames[0].permute(1, 2, 0).numpy() * 255).round().astype(np.uint8)
        ident = engine.create_identity(photo, already_cropped=True)

        # Stage A: reconstruction from real motion
        real_motion = extract(engine.renderer, spec, frames)
        recon = np.concatenate([engine.render(ident, torch.from_numpy(real_motion[i : i + 32])) for i in range(0, t, 32)])
        rt = to_tensor(recon)

        # Stage B: audio -> live session -> frames
        t0 = time.perf_counter()
        gen, _ = engine.render_offline(ident, audio, tail_frames=0, watermark=False, steps=args.steps)
        dt = time.perf_counter() - t0
        gen = gen[:t]
        gen_motion = extract(engine.renderer, spec, to_tensor(gen))

        real_u8 = (frames.permute(0, 2, 3, 1).numpy() * 255).round().astype(np.uint8)
        skin = skin_colour(photo, c["mouth_box"])
        m_real = mouth_readout(real_u8, c["mouth_box"], skin)
        m_gen = mouth_readout(gen, c["mouth_box"], skin)
        m_rec = mouth_readout(recon, c["mouth_box"], skin)
        other = clips[(k + 1) % len(clips)]
        n_o = min(t, len(other["gt_mouth"]))

        row = {
            "clip": it["clip"],
            "seconds": t / 25,
            "recon_psnr": psnr(rt, frames),
            "recon_ssim": ssim(rt, frames),
            "mouth_corr_real_video": lagged_corr(c["gt_mouth"][:t], m_real)[0],
            "mouth_corr_recon": lagged_corr(c["gt_mouth"][:t], m_rec)[0],
            "mouth_corr_generated": lagged_corr(c["gt_mouth"][:t], m_gen)[0],
            "mouth_lag_generated": lagged_corr(c["gt_mouth"][:t], m_gen)[1],
            "mouth_corr_generated_vs_other_audio": lagged_corr(other["gt_mouth"][:n_o], m_gen[:n_o])[0],
            "sync_real": sync_metrics(expert, logmel, snorm, spec, audio, real_motion),
            "sync_generated": sync_metrics(expert, logmel, snorm, spec, audio, gen_motion),
            "sync_generated_vs_other_audio": sync_metrics(expert, logmel, snorm, spec, other["audio"][: n_o * 640], gen_motion[:n_o]),
            "motion_real": motion_stats(real_motion, spec),
            "motion_generated": motion_stats(gen_motion, spec),
            "realtime_factor": dt / (len(audio) / 16000),
        }
        for key in ("sync_real", "sync_generated", "sync_generated_vs_other_audio"):
            row[key].pop("curve")
        rows.append(row)
        print(
            f"{it['clip']}: psnr {row['recon_psnr']:.1f} ssim {row['recon_ssim']:.3f} | mouth corr real {row['mouth_corr_real_video']:.2f} "
            f"recon {row['mouth_corr_recon']:.2f} gen {row['mouth_corr_generated']:.2f} (lag {row['mouth_lag_generated']}) "
            f"other-audio {row['mouth_corr_generated_vs_other_audio']:.2f} | sync gen off {row['sync_generated']['offset']} "
            f"conf {row['sync_generated']['confidence']:.3f} (real {row['sync_real']['confidence']:.3f}, other "
            f"{row['sync_generated_vs_other_audio']['confidence']:.3f}) | rtf {row['realtime_factor']:.2f}",
            flush=True,
        )
        write_video(out / f"{it['clip']}.mp4", [real_u8, recon, gen], audio)
        idx = np.linspace(10, t - 1, 10).astype(int)
        strip.append(np.concatenate([np.concatenate(list(a[idx]), axis=1) for a in (real_u8, recon, gen)], axis=0))

    def mean(key, sub=None):
        vals = [r[key][sub] if sub else r[key] for r in rows]
        return float(np.mean(vals))

    summary = {
        "clips": len(rows),
        "recon_psnr": mean("recon_psnr"),
        "recon_ssim": mean("recon_ssim"),
        "mouth_corr_real_video": mean("mouth_corr_real_video"),
        "mouth_corr_recon": mean("mouth_corr_recon"),
        "mouth_corr_generated": mean("mouth_corr_generated"),
        "mouth_corr_generated_vs_other_audio": mean("mouth_corr_generated_vs_other_audio"),
        "sync_conf_real": mean("sync_real", "confidence"),
        "sync_conf_generated": mean("sync_generated", "confidence"),
        "sync_conf_generated_vs_other_audio": mean("sync_generated_vs_other_audio", "confidence"),
        "sync_abs_offset_generated": float(np.mean([abs(r["sync_generated"]["offset"]) for r in rows])),
        "realtime_factor": mean("realtime_factor"),
    }
    (out / "results.json").write_text(json.dumps({"summary": summary, "clips": rows}, indent=1))
    Image.fromarray(np.concatenate(strip, axis=0)).resize((strip[0].shape[1] * 2, strip[0].shape[0] * len(strip) * 2), Image.NEAREST).save(out / "strip.png")
    print(json.dumps(summary, indent=1))
    print(f"wrote {out}/results.json, {out}/strip.png and one MP4 per clip (real | reconstruction | generated)")


if __name__ == "__main__":
    sys.exit(main())
