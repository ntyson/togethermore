"""Latency / throughput benchmark with random weights (speed does not depend on training).

    python scripts/benchmark.py --config configs/base.yaml --device cuda --streams 1 4 8

Reports, per live stream: animator time per chunk, renderer time per frame, and the real-time factor
(compute time / media time; must stay well under 1.0). With N streams the GPU is time-shared, so the per-stream
real-time factor multiplies by roughly N unless renders are batched across sessions.
"""

from __future__ import annotations

import argparse
import time

import torch

from tmavatar import checkpoint as ckpt
from tmavatar.config import ModelConfig
from tmavatar.motion.stream import AnimatorStream


def sync(device):
    if device.type == "cuda":
        torch.cuda.synchronize()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default="configs/base.yaml")
    ap.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    ap.add_argument("--chunks", type=int, default=20)
    ap.add_argument("--streams", type=int, nargs="+", default=[1])
    ap.add_argument("--steps", type=int, default=None)
    args = ap.parse_args()
    dev = torch.device(args.device)
    cfg = ModelConfig.load(args.config)
    renderer = ckpt.build_renderer(cfg).to(dev).eval()
    animator = ckpt.build_animator(cfg).to(dev).eval()
    spec = ckpt.spec_for(cfg)
    amp = torch.autocast("cuda", dtype=torch.bfloat16) if dev.type == "cuda" else torch.autocast("cpu", enabled=False)
    c = cfg.animator.chunk
    a = cfg.audio
    print(f"{cfg.name}: renderer {sum(p.numel() for p in renderer.parameters()) / 1e6:.1f}M, animator {animator.num_params() / 1e6:.1f}M, "
          f"{cfg.renderer.output_size}px, chunk {c} frames ({c * 1000 // a.fps} ms), device {dev}")
    with torch.no_grad(), amp:
        src = renderer.encode_source(torch.rand(1, 3, cfg.renderer.input_size, cfg.renderer.input_size, device=dev))
        stream = AnimatorStream(animator, torch.zeros(spec.dim, device=dev), steps=args.steps)
        stream.seed_static()
        mel_len = a.mels_per_frame * (c + a.left_frames + a.right_frames)
        mel = torch.randn(1, a.n_mels, mel_len, device=dev)
        for n_streams in args.streams:
            t_anim = t_rend = 0.0
            for i in range(args.chunks + 2):
                sync(dev)
                t0 = time.perf_counter()
                for _ in range(n_streams):
                    x = stream.generate(i * c, animator.encode_audio(mel))
                sync(dev)
                t1 = time.perf_counter()
                motion = spec.unpack(x[0].float().expand(n_streams * c, -1))
                renderer.render(src, motion)  # one batched render for all streams' chunks
                sync(dev)
                t2 = time.perf_counter()
                if i >= 2:  # warm-up
                    t_anim += t1 - t0
                    t_rend += t2 - t1
            per_chunk = (t_anim + t_rend) / args.chunks
            media = c / a.fps
            print(f"  streams={n_streams}: animator {t_anim / args.chunks * 1000 / n_streams:.1f} ms/chunk/stream, "
                  f"renderer {t_rend / args.chunks / (n_streams * c) * 1000:.1f} ms/frame (batched), "
                  f"real-time factor {per_chunk / media:.2f} ({'OK' if per_chunk < 0.7 * media else 'TOO SLOW'})")


if __name__ == "__main__":
    main()
