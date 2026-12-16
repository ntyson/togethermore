"""Stage B: train the streaming animator (audio -> motion).

    torchrun --nproc_per_node 8 -m tmavatar.train.train_animator --normalizer runs/motion/normalizer.pt \
        --sync runs/sync/sync.pt --data /datasets/vox2_clips /datasets/hdtf_clips --out runs/animator_base
"""

from __future__ import annotations

import argparse
from pathlib import Path

import torch

from .. import checkpoint as ckpt
from ..audio.features import LogMel
from ..config import ModelConfig
from ..data.datasets import MotionWindows, load_index_multi
from ..motion.objective import animator_loss
from .common import EMA, Env, Logger, loader, lr_at, set_lr, to_device


class AnimatorLoss(torch.nn.Module):
    def __init__(self, animator, sync, expr_dims, logmel, w_sync, w_vel):
        super().__init__()
        self.animator = animator
        self.sync = sync
        self.logmel = logmel
        self.expr_dims = expr_dims
        self.w_sync, self.w_vel = w_sync, w_vel

    def forward(self, b):
        with torch.no_grad():
            b = dict(b)
            b["mel"] = self.logmel(b.pop("audio"), padded=True)
            if "partner_audio" in b:
                b["partner_mel"] = self.logmel(b.pop("partner_audio"), padded=True)
        return animator_loss(self.animator, b, self.sync, self.expr_dims, w_vel=self.w_vel, w_sync=self.w_sync)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--normalizer", required=True)
    ap.add_argument("--sync", default=None, help="sync.pt (strongly recommended)")
    ap.add_argument("--config", default=None, help="override the animator section from this YAML (renderer must match)")
    ap.add_argument("--data", nargs="+", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--steps", type=int, default=300_000)
    ap.add_argument("--batch", type=int, default=64)
    ap.add_argument("--lr", type=float, default=1e-4)
    ap.add_argument("--warmup", type=int, default=2000)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--device", default=None)
    ap.add_argument("--w-sync", type=float, default=0.1)
    ap.add_argument("--w-vel", type=float, default=0.5)
    ap.add_argument("--ema", type=float, default=0.9999)
    ap.add_argument("--log-every", type=int, default=100)
    ap.add_argument("--ckpt-every", type=int, default=5000)
    ap.add_argument("--resume", default=None)
    ap.add_argument("--no-amp", action="store_true")
    args = ap.parse_args(argv)

    env = Env(args.device)
    nb = ckpt.load_raw(args.normalizer)
    cfg = ModelConfig.from_dict(nb["config"])
    if args.config:
        override = ModelConfig.load(args.config)
        if override.renderer != cfg.renderer:
            raise ValueError("--config renderer section differs from the renderer the motion was extracted with")
        cfg = override
    norm = ckpt.build_normalizer(cfg, nb["normalizer"])
    ds = MotionWindows(load_index_multi(args.data), cfg, norm, length=args.steps * args.batch * env.world + 1)
    it = loader(ds, args.batch, args.workers, env)

    animator = ckpt.build_animator(cfg).to(env.device)
    sync = None
    if args.sync:
        sb = ckpt.load_raw(args.sync)
        sync = ckpt.build_sync(cfg, sb["sync"]).to(env.device).eval().requires_grad_(False)
    spec = ckpt.spec_for(cfg)
    model = env.wrap(AnimatorLoss(animator, sync, spec.expression_dims, LogMel(cfg.audio).to(env.device), args.w_sync, args.w_vel))
    decay, no_decay = [], []
    for n, p in animator.named_parameters():
        (no_decay if p.ndim < 2 or "null" in n or "table" in n or "emb" in n else decay).append(p)
    opt = torch.optim.AdamW([{"params": decay, "weight_decay": 0.01}, {"params": no_decay, "weight_decay": 0.0}], lr=args.lr, betas=(0.9, 0.99))
    ema = EMA(animator, args.ema)
    start = 0
    if args.resume:
        blob = ckpt.load_raw(args.resume)
        animator.load_state_dict(blob["animator"])
        ema.model.load_state_dict(blob["animator_ema"])
        opt.load_state_dict(blob["opt"])
        start = blob["step"]
    log = Logger(args.out, env.main)
    if env.main:
        print(f"animator {animator.num_params() / 1e6:.1f}M params, motion dim {spec.dim}, window {ds.t} frames, {len(ds.items)} clips")
    for step in range(start, args.steps):
        b = to_device(next(it), env.device)
        lr = lr_at(step, args.lr, args.warmup, args.steps)
        set_lr(opt, lr)
        animator.train()
        with env.autocast(not args.no_amp):
            loss, logs = model(b)
        opt.zero_grad(set_to_none=True)
        loss.backward()
        gn = torch.nn.utils.clip_grad_norm_(animator.parameters(), 1.0)
        opt.step()
        ema.update(animator, decay=min(args.ema, (1 + step) / (10 + step)))
        if env.main and (step + 1) % args.log_every == 0:
            log.log(step + 1, loss=loss.detach(), lr=lr, grad=gn, **logs)
        if env.main and ((step + 1) % args.ckpt_every == 0 or step + 1 == args.steps):
            ckpt.save(Path(args.out) / "animator.pt", cfg, animator=animator, animator_ema=ema.model, normalizer=norm, opt=opt, step=step + 1)


if __name__ == "__main__":
    main()
