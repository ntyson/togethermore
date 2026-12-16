"""Run the trained renderer's motion extractor over every clip, writing <clip>/motion.npy, and fit the normaliser.

    python -m tmavatar.train.extract_motion --renderer runs/renderer_base/renderer.pt --data /datasets/vox2_clips --out runs/motion
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import torch
from tqdm import tqdm

from .. import checkpoint as ckpt
from ..data.datasets import clip_dir, load_frame, load_index_multi


@torch.no_grad()
def extract_clip(renderer, spec, item, device, batch: int = 64) -> np.ndarray:
    size = renderer.cfg.input_size
    out = []
    for s in range(0, item["num_frames"], batch):
        frames = torch.stack([load_frame(item, i, size) for i in range(s, min(item["num_frames"], s + batch))]).to(device)
        out.append(spec.pack(renderer.extract_motion(frames)).float().cpu().numpy())
    return np.concatenate(out)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--renderer", required=True)
    ap.add_argument("--data", nargs="+", required=True)
    ap.add_argument("--out", required=True, help="where normalizer.pt is written")
    ap.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    ap.add_argument("--overwrite", action="store_true")
    ap.add_argument("--max-frames-for-stats", type=int, default=2_000_000)
    args = ap.parse_args(argv)

    bundle = ckpt.load_bundle(args.renderer, None)
    renderer = bundle.renderer.to(args.device).eval()
    spec = bundle.spec
    items = load_index_multi(args.data)
    stats = []
    budget = args.max_frames_for_stats
    for it in tqdm(items, desc="motion"):
        path = clip_dir(it) / "motion.npy"
        if path.exists() and not args.overwrite:
            m = np.load(path)
        else:
            m = extract_clip(renderer, spec, it, args.device)
            np.save(path, m.astype(np.float32))
        if budget > 0:
            stats.append(m[:: max(1, len(m) // 200)])
            budget -= len(stats[-1])
    norm = ckpt.build_normalizer(bundle.cfg).fit(np.concatenate(stats))
    Path(args.out).mkdir(parents=True, exist_ok=True)
    ckpt.save(Path(args.out) / "normalizer.pt", bundle.cfg, normalizer=norm)
    print(f"wrote motion for {len(items)} clips; normaliser -> {Path(args.out) / 'normalizer.pt'}")


if __name__ == "__main__":
    main()
