"""Personalise an identity from its capture video (the ~1 minute the person records while reading the script).

Zero-shot identities work instantly from one photo. This optional background job (a few minutes on one GPU) fine-tunes
the appearance encoder, warping and generator on the person's own frames, so their teeth, mouth interior, smile lines
and glasses are theirs instead of plausible guesses. The motion extractor stays frozen, so the motion space (and the
animator) are unchanged. The result is stored in the identity file and picked up by the engine automatically.

    python -m tmavatar.train.personalize --renderer runs/renderer.pt --identity data/identities/<id>/identity.pt \
        --video capture.webm --steps 1500
"""

from __future__ import annotations

import argparse
import random
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F

from .. import checkpoint as ckpt
from ..data.preprocess import apply_crop
from ..losses.perceptual import VGGPerceptual
from ..render.discriminator import MultiScaleDiscriminator
from ..runtime.identity import Identity, crop_portrait, to_tensor
from .common import Env
from .train_renderer import DEFAULT_WEIGHTS, DiscriminatorLoss, GeneratorLoss

TUNED = ("appearance", "dense_motion", "generator")


def frames_from_video(path: str, fps: int = 25, max_frames: int = 1500) -> list[np.ndarray]:
    from ..data.preprocess import decode_frames

    out = []
    for f in decode_frames(path, fps):
        out.append(f)
        if len(out) >= max_frames:
            break
    return out


def personalize(renderer_ckpt: str, identity: Identity, frames: list[np.ndarray], steps: int = 1500, batch: int = 4, lr: float = 2e-5, device=None, perceptual: str = "vgg", log_every: int = 100) -> Identity:
    env = Env(device)
    blob = ckpt.load_raw(renderer_ckpt)
    cfg = ckpt.ModelConfig.from_dict(blob["config"])
    r = ckpt.build_renderer(cfg, blob.get("renderer_ema", blob["renderer"])).to(env.device)
    r.motion.requires_grad_(False)
    disc = MultiScaleDiscriminator().to(env.device)
    use_gan = "discriminator" in blob
    if use_gan:
        disc.load_state_dict(blob["discriminator"])
    rc = cfg.renderer
    _, box = crop_portrait(frames[len(frames) // 2], rc.output_size)
    crops = [apply_crop(f, box, rc.output_size) for f in frames]
    portrait = identity.portrait
    perc = VGGPerceptual(pretrained=perceptual == "vgg").to(env.device) if perceptual != "none" else None
    g_loss = GeneratorLoss(r, perc, dict(DEFAULT_WEIGHTS, cross_gan=0.0, cycle=0.0, pose=0.0))
    d_loss = DiscriminatorLoss(disc)
    params = [p for n in TUNED for p in getattr(r, n).parameters()]
    opt_g = torch.optim.Adam(params, lr=lr, betas=(0.5, 0.999))
    opt_d = torch.optim.Adam(disc.parameters(), lr=lr, betas=(0.5, 0.999))
    rng = random.Random(0)
    no_boxes = torch.tensor([[0.0, 0.0, 1.0, 1.0]] * batch, device=env.device)
    zeros = torch.zeros(batch, device=env.device)

    def img(a, size):
        return F.interpolate(to_tensor(a, env.device, torch.float32), size=(size, size), mode="bilinear", antialias=True, align_corners=False)[0]

    for step in range(steps):
        src = [portrait if rng.random() < 0.5 else crops[rng.randrange(len(crops))] for _ in range(batch)]
        drv = [crops[rng.randrange(len(crops))] for _ in range(batch)]
        b = {
            "source": torch.stack([img(s, rc.input_size) for s in src]),
            "driving": torch.stack([img(d, rc.input_size) for d in drv]),
            "target": torch.stack([img(d, rc.output_size) for d in drv]),
            "mouth_box": no_boxes, "mouth_box_valid": zeros, "eye_box": no_boxes, "eye_box_valid": zeros,
            "pose": torch.zeros(batch, 3, device=env.device), "pose_valid": zeros,
        }
        disc.requires_grad_(False)
        with env.autocast():
            loss, logs, out, fakes = g_loss(b, disc, use_gan, False)
        opt_g.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(params, 1.0)
        opt_g.step()
        if use_gan:
            disc.requires_grad_(True)
            with env.autocast():
                ld = d_loss(b["target"], [out.detach()])
            opt_d.zero_grad(set_to_none=True)
            ld.backward()
            opt_d.step()
        if (step + 1) % log_every == 0:
            print(f"[personalize {step + 1}/{steps}] " + " ".join(f"{k}={float(v):.4f}" for k, v in logs.items()), flush=True)

    r.eval()
    with torch.no_grad():
        src = r.encode_source(to_tensor(portrait, env.device, torch.float32))
    identity.source = src
    identity.renderer_state = {k: v.detach().half().cpu() for k, v in r.state_dict().items() if k.split(".")[0] in TUNED}
    identity.meta["personalized"] = {"steps": steps, "frames": len(crops)}
    return identity


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--renderer", required=True)
    ap.add_argument("--identity", required=True)
    ap.add_argument("--video", required=True)
    ap.add_argument("--steps", type=int, default=1500)
    ap.add_argument("--batch", type=int, default=4)
    ap.add_argument("--lr", type=float, default=2e-5)
    ap.add_argument("--device", default=None)
    ap.add_argument("--perceptual", choices=["vgg", "vgg-random", "none"], default="vgg")
    ap.add_argument("--out", default=None, help="defaults to overwriting --identity")
    args = ap.parse_args(argv)
    ident = Identity.load(args.identity)
    frames = frames_from_video(args.video)
    ident = personalize(args.renderer, ident, frames, args.steps, args.batch, args.lr, args.device, args.perceptual)
    ident.save(Path(args.out or args.identity))
    print(f"personalised identity saved to {args.out or args.identity}")


if __name__ == "__main__":
    main()
