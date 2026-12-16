"""Stage B0: train the motion-space lip-sync expert (contrastive, with time-shifted hard negatives).

    python -m tmavatar.train.train_sync --normalizer runs/motion/normalizer.pt --data /datasets/vox2_clips --out runs/sync
"""

from __future__ import annotations

import argparse
from pathlib import Path

import torch

from .. import checkpoint as ckpt
from ..audio.features import LogMel
from ..config import ModelConfig
from ..data.datasets import SyncWindows, load_index_multi
from .common import Env, Logger, loader, lr_at, set_lr, to_device


class SyncLoss(torch.nn.Module):
    def __init__(self, sync, logmel):
        super().__init__()
        self.sync = sync
        self.logmel = logmel

    def forward(self, b):
        with torch.no_grad():
            mel = self.logmel(b["audio"], padded=True)
            neg = self.logmel(b["neg_audio"].flatten(0, 1), padded=True).unflatten(0, b["neg_audio"].shape[:2])
        return self.sync.contrastive_loss(mel, b["motion"], neg)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--normalizer", required=True, help="normalizer.pt from extract_motion (carries the config)")
    ap.add_argument("--data", nargs="+", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--steps", type=int, default=100_000)
    ap.add_argument("--batch", type=int, default=256)
    ap.add_argument("--lr", type=float, default=3e-4)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--device", default=None)
    ap.add_argument("--log-every", type=int, default=100)
    ap.add_argument("--ckpt-every", type=int, default=5000)
    args = ap.parse_args(argv)

    env = Env(args.device)
    nb = ckpt.load_raw(args.normalizer)
    cfg = ModelConfig.from_dict(nb["config"])
    norm = ckpt.build_normalizer(cfg, nb["normalizer"])
    ds = SyncWindows(load_index_multi(args.data), cfg, norm, length=args.steps * args.batch + 1)
    it = loader(ds, args.batch, args.workers, env)
    sync = ckpt.build_sync(cfg).to(env.device)
    model = env.wrap(SyncLoss(sync, LogMel(cfg.audio).to(env.device)))
    opt = torch.optim.AdamW(sync.parameters(), lr=args.lr, weight_decay=0.01)
    log = Logger(args.out, env.main)
    for step in range(args.steps):
        b = to_device(next(it), env.device)
        set_lr(opt, lr_at(step, args.lr, 1000, args.steps))
        loss, logs = model(b)
        opt.zero_grad(set_to_none=True)
        loss.backward()
        opt.step()
        if env.main and (step + 1) % args.log_every == 0:
            log.log(step + 1, loss=loss.detach(), **logs)
        if env.main and ((step + 1) % args.ckpt_every == 0 or step + 1 == args.steps):
            ckpt.save(Path(args.out) / "sync.pt", cfg, sync=sync, normalizer=norm, step=step + 1)


if __name__ == "__main__":
    main()
