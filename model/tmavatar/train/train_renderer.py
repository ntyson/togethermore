"""Stage A: train the face renderer by self-reenactment, plus cross-identity cycle consistency.

    torchrun --nproc_per_node 8 -m tmavatar.train.train_renderer --config configs/base.yaml \
        --data /datasets/vox2_clips /datasets/hdtf_clips --out runs/renderer_base --steps 400000 --batch 8

Losses: multi-scale VGG perceptual + L1, mouth/eye regional reconstruction, hinge GAN + feature matching, keypoint
equivariance, keypoint/deformation priors, pseudo-GT head pose, and a cross-identity cycle (render person B with A's
motion, re-extract the motion, it must match A's) that keeps motion and identity disentangled for one-shot use.
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image

from .. import checkpoint as ckpt
from ..config import ModelConfig
from ..data.datasets import RendererPairs, load_index_multi
from ..losses.gan import d_hinge, feature_matching, g_hinge
from ..losses.geometry import apply_affine, equivariance_loss, keypoint_prior, pose_loss, random_affine
from ..losses.perceptual import VGGPerceptual
from ..render.discriminator import MultiScaleDiscriminator
from ..render.encoders import Motion, affine_crop
from ..render.renderer import FaceRenderer
from .common import EMA, Env, Logger, loader, lr_at, set_lr, to_device

DEFAULT_WEIGHTS = dict(perc=1.0, l1=1.0, mouth=2.0, eye=0.5, gan=0.1, fm=1.0, equiv=1.0, kp=1.0, exp=0.1, z=0.01, pose=0.2, cycle=0.5, cross_gan=0.05)


def region_loss(out, target, boxes, valid, size, perceptual):
    """Reconstruction on a crop (mouth or eyes), only where the dataset gave a box."""
    if valid.sum() == 0:
        return out.new_zeros(())
    a, b = affine_crop(out, boxes, size), affine_crop(target, boxes, size)
    per = (a - b).abs().mean((1, 2, 3))
    loss = (per * valid).sum() / valid.sum()
    if perceptual is not None and size >= 32:
        loss = loss + perceptual(a[valid > 0], b[valid > 0])
    return loss


class GeneratorLoss(torch.nn.Module):
    """Everything the generator step computes, in one forward so DistributedDataParallel sees a single graph."""

    def __init__(self, renderer: FaceRenderer, perceptual: VGGPerceptual | None, weights: dict):
        super().__init__()
        self.renderer = renderer
        self.perceptual = perceptual
        self.w = weights

    def forward(self, batch, disc, use_gan: bool, cross_id: bool):
        r, w, perceptual = self.renderer, self.w, self.perceptual
        out, src, drv, aux = r(batch["source"], batch["driving"])
        target = batch["target"]
        logs = {}
        loss = w["l1"] * (out - target).abs().mean()
        if perceptual is not None:
            lp = perceptual(out, target)
            loss = loss + w["perc"] * lp
            logs["perc"] = lp.detach()
        rs = max(16, r.cfg.output_size // 4)
        lm = region_loss(out, target, batch["mouth_box"], batch["mouth_box_valid"], rs, perceptual)
        le = region_loss(out, target, batch["eye_box"], batch["eye_box_valid"], rs, perceptual)
        loss = loss + w["mouth"] * lm + w["eye"] * le

        theta = random_affine(out.shape[0], out.device)
        m_w = r.extract_motion(apply_affine(batch["driving"], theta))
        leq = equivariance_loss(aux["kp_d"], m_w.keypoints(src.motion.kp_c), theta)
        lkp = keypoint_prior(src.motion.kp_c)
        lexp = drv.exp.abs().mean()
        lz = drv.z.pow(2).mean() if drv.z.numel() else out.new_zeros(())
        lpose = pose_loss(drv.pose_logits, drv.pose, batch["pose"], batch["pose_valid"]) if batch["pose_valid"].sum() > 0 else out.new_zeros(())
        loss = loss + w["equiv"] * leq + w["kp"] * lkp + w["exp"] * lexp + w["z"] * lz + w["pose"] * lpose
        logs.update(l1=(out - target).abs().mean().detach(), mouth=lm.detach(), eq=leq.detach(), kp=lkp.detach(), pose=lpose.detach())

        fakes = [out]
        if cross_id and out.shape[0] > 1:
            # Person (i-1)'s appearance with person i's motion; re-extracted motion must match i's motion.
            perm = torch.roll(torch.arange(out.shape[0], device=out.device), 1)
            src_b = type(src)(src.feat[perm], src.motion.index(perm), src.kp[perm])
            tm = drv.detach()
            x_cross = r.render(src_b, Motion(tm.pose, tm.t, tm.scale, tm.exp, tm.z))
            m_x = r.extract_motion(x_cross)
            lcyc = (m_x.exp - tm.exp).abs().mean() + ((m_x.pose - tm.pose).abs() / 30).mean()
            if tm.z.numel():
                lcyc = lcyc + (m_x.z - tm.z).abs().mean()
            loss = loss + w["cycle"] * lcyc
            logs["cycle"] = lcyc.detach()
            fakes.append(x_cross)

        if use_gan:
            d_fake = disc(out)
            with torch.no_grad():
                d_real = disc(target)
            lg, lfm = g_hinge(d_fake), feature_matching(d_real, d_fake)
            loss = loss + w["gan"] * lg + w["fm"] * lfm
            if len(fakes) > 1:
                loss = loss + w["cross_gan"] * g_hinge(disc(fakes[1]))
            logs.update(g=lg.detach(), fm=lfm.detach())
        logs["loss"] = loss.detach()
        return loss, logs, out, fakes


class DiscriminatorLoss(torch.nn.Module):
    def __init__(self, disc: MultiScaleDiscriminator):
        super().__init__()
        self.disc = disc

    def forward(self, real, fakes):
        real_out = self.disc(real)
        ld = d_hinge(real_out, self.disc(fakes[0]))
        if len(fakes) > 1:
            ld = ld + 0.5 * d_hinge(real_out, self.disc(fakes[1]))
        return ld


def save_samples(path: Path, batch, out, n: int = 4):
    rows = []
    for i in range(min(n, out.shape[0])):
        s = F.interpolate(batch["source"][i : i + 1], size=out.shape[-2:], mode="bilinear", align_corners=False)[0]
        row = torch.cat([s, batch["target"][i], out[i].detach().float()], dim=-1)
        rows.append(row)
    grid = torch.cat(rows, dim=-2).clamp(0, 1).permute(1, 2, 0).cpu().numpy()
    Image.fromarray((grid * 255).astype(np.uint8)).save(path)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", required=True)
    ap.add_argument("--data", nargs="+", required=True, help="preprocessed clip roots")
    ap.add_argument("--out", required=True)
    ap.add_argument("--steps", type=int, default=400_000)
    ap.add_argument("--batch", type=int, default=8)
    ap.add_argument("--lr", type=float, default=2e-4)
    ap.add_argument("--warmup", type=int, default=2000)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--device", default=None)
    ap.add_argument("--gan-start", type=int, default=20_000)
    ap.add_argument("--cross-id-prob", type=float, default=0.25)
    ap.add_argument("--perceptual", choices=["vgg", "vgg-random", "none"], default="vgg")
    ap.add_argument("--disc-base", type=int, default=64)
    ap.add_argument("--ema", type=float, default=0.999)
    ap.add_argument("--log-every", type=int, default=50)
    ap.add_argument("--ckpt-every", type=int, default=5000)
    ap.add_argument("--sample-every", type=int, default=1000)
    ap.add_argument("--resume", default=None)
    ap.add_argument("--init", default=None, help="start from these renderer weights (e.g. for personalization)")
    ap.add_argument("--no-amp", action="store_true")
    ap.add_argument("--weights", default="", help="override loss weights, e.g. 'mouth=4,gan=0.2'")
    args = ap.parse_args(argv)

    env = Env(args.device)
    cfg = ModelConfig.load(args.config)
    w = dict(DEFAULT_WEIGHTS)
    for kv in filter(None, args.weights.split(",")):
        k, v = kv.split("=")
        w[k] = float(v)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    items = load_index_multi(args.data, min_frames=10)
    ds = RendererPairs(items, cfg, length=args.steps * args.batch * env.world + 1)
    it = loader(ds, args.batch, args.workers, env)

    renderer = FaceRenderer(cfg.renderer).to(env.device)
    disc = MultiScaleDiscriminator(base=args.disc_base).to(env.device)
    start = 0
    if args.init:
        blob = ckpt.load_raw(args.init)
        renderer.load_state_dict(blob.get("renderer_ema", blob["renderer"]))
        if "discriminator" in blob:
            disc.load_state_dict(blob["discriminator"])
    ema = EMA(renderer, args.ema)
    opt_g = torch.optim.Adam(renderer.parameters(), lr=args.lr, betas=(0.5, 0.999))
    opt_d = torch.optim.Adam(disc.parameters(), lr=args.lr, betas=(0.5, 0.999))
    if args.resume:
        blob = ckpt.load_raw(args.resume)
        renderer.load_state_dict(blob["renderer"])
        ema.model.load_state_dict(blob["renderer_ema"])
        disc.load_state_dict(blob["discriminator"])
        opt_g.load_state_dict(blob["opt_g"])
        opt_d.load_state_dict(blob["opt_d"])
        start = blob["step"]
    perceptual = None
    if args.perceptual != "none":
        perceptual = VGGPerceptual(pretrained=args.perceptual == "vgg").to(env.device)
    g_loss = env.wrap(GeneratorLoss(renderer, perceptual, w))
    d_loss = env.wrap(DiscriminatorLoss(disc))
    log = Logger(out_dir, env.main)
    if env.main:
        n = sum(p.numel() for p in renderer.parameters()) / 1e6
        print(f"renderer {n:.1f}M params on {env.device}; {len(items)} clips")

    gen = torch.Generator().manual_seed(env.rank)
    for step in range(start, args.steps):
        batch = to_device(next(it), env.device)
        lr = lr_at(step, args.lr, args.warmup, args.steps, final_frac=0.25)
        set_lr(opt_g, lr)
        set_lr(opt_d, lr)
        use_gan = step >= args.gan_start
        cross = bool(torch.rand(1, generator=gen) < args.cross_id_prob)
        renderer.train()
        disc.requires_grad_(False)
        with env.autocast(not args.no_amp):
            loss, logs, out, fakes = g_loss(batch, disc, use_gan, cross)
        opt_g.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(renderer.parameters(), 1.0)
        opt_g.step()
        disc.requires_grad_(True)
        if use_gan:
            with env.autocast(not args.no_amp):
                ld = d_loss(batch["target"], [f.detach() for f in fakes])
            opt_d.zero_grad(set_to_none=True)
            ld.backward()
            opt_d.step()
            logs["d"] = ld.detach()
        ema.update(renderer, decay=min(args.ema, (1 + step) / (10 + step)))

        if env.main and (step + 1) % args.log_every == 0:
            log.log(step + 1, lr=lr, **logs)
        if env.main and (step + 1) % args.sample_every == 0:
            save_samples(out_dir / f"sample_{step + 1:07d}.png", batch, out)
        if env.main and ((step + 1) % args.ckpt_every == 0 or step + 1 == args.steps):
            ckpt.save(out_dir / "renderer.pt", cfg, renderer=renderer, renderer_ema=ema.model, discriminator=disc, opt_g=opt_g, opt_d=opt_d, step=step + 1)
    if env.main:
        print(f"done: {out_dir / 'renderer.pt'}")


if __name__ == "__main__":
    main()
