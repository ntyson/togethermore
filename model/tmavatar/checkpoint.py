"""Checkpoint bundles. Every file carries its config so a checkpoint is self-describing."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import torch

from .config import ModelConfig
from .motion.animator import Animator
from .motion.representation import MotionNormalizer, MotionSpec
from .motion.sync import SyncExpert
from .render.renderer import FaceRenderer


def save(path: str | Path, cfg: ModelConfig, **parts) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    blob = {"config": cfg.to_dict(), "format": "tmavatar-1"}
    for k, v in parts.items():
        blob[k] = v.state_dict() if hasattr(v, "state_dict") else v
    tmp = path.with_suffix(path.suffix + ".tmp")
    torch.save(blob, tmp)
    tmp.replace(path)


def load_raw(path: str | Path, map_location="cpu") -> dict:
    return torch.load(path, map_location=map_location, weights_only=False)


def spec_for(cfg: ModelConfig) -> MotionSpec:
    return MotionSpec(cfg.renderer.num_kp, cfg.renderer.exp_latent_dim)


def build_renderer(cfg: ModelConfig, state: dict | None = None) -> FaceRenderer:
    r = FaceRenderer(cfg.renderer)
    if state is not None:
        r.load_state_dict(state)
    return r


def build_animator(cfg: ModelConfig, state: dict | None = None) -> Animator:
    a = Animator(cfg.animator, cfg.audio, spec_for(cfg).dim)
    if state is not None:
        a.load_state_dict(state)
    return a


def build_sync(cfg: ModelConfig, state: dict | None = None) -> SyncExpert:
    s = SyncExpert(cfg.audio, cfg.sync, len(spec_for(cfg).expression_dims))
    if state is not None:
        s.load_state_dict(state)
    return s


def build_normalizer(cfg: ModelConfig, state: dict | None = None) -> MotionNormalizer:
    n = MotionNormalizer(spec_for(cfg).dim)
    if state is not None:
        n.load_state_dict(state)
    return n


@dataclass
class Bundle:
    cfg: ModelConfig
    renderer: FaceRenderer
    animator: Animator | None
    normalizer: MotionNormalizer
    spec: MotionSpec

    def to(self, device, dtype=None) -> "Bundle":
        self.renderer.to(device=device, dtype=dtype)
        if self.animator is not None:
            self.animator.to(device=device, dtype=dtype)
        self.normalizer.to(device=device)
        return self


def load_bundle(renderer_ckpt: str | Path, animator_ckpt: str | Path | None, use_ema: bool = True) -> Bundle:
    """Load the inference models. Prefers EMA weights when the checkpoint has them."""
    rb = load_raw(renderer_ckpt)
    cfg = ModelConfig.from_dict(rb["config"])
    renderer = build_renderer(cfg, rb.get("renderer_ema" if use_ema and "renderer_ema" in rb else "renderer"))
    animator, normalizer = None, build_normalizer(cfg, rb.get("normalizer"))
    if animator_ckpt is not None:
        ab = load_raw(animator_ckpt)
        acfg = ModelConfig.from_dict(ab["config"])
        if acfg.renderer != cfg.renderer:
            raise ValueError("animator was trained on a different renderer motion space")
        cfg = acfg
        animator = build_animator(cfg, ab.get("animator_ema" if use_ema and "animator_ema" in ab else "animator"))
        normalizer = build_normalizer(cfg, ab["normalizer"])
    renderer.eval()
    if animator is not None:
        animator.eval()
    return Bundle(cfg, renderer, animator, normalizer, spec_for(cfg))
