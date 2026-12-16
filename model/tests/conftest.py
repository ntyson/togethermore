from pathlib import Path

import numpy as np
import pytest
import torch

from tmavatar import checkpoint as ckpt
from tmavatar.config import ModelConfig
from tmavatar.data.synthetic import make_clip, random_identity

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="session")
def tiny_cfg() -> ModelConfig:
    return ModelConfig.load(ROOT / "configs" / "tiny.yaml")


def _perturb(m: torch.nn.Module, scale: float = 0.02):
    """Zero-initialised output layers make an untrained model trivially static; nudge them so tests see real work."""
    with torch.no_grad():
        for p in m.parameters():
            p.add_(torch.randn_like(p) * scale)
    return m


@pytest.fixture(scope="session")
def tiny_ckpts(tmp_path_factory, tiny_cfg):
    torch.manual_seed(0)
    d = tmp_path_factory.mktemp("ckpt")
    cfg = tiny_cfg
    renderer = _perturb(ckpt.build_renderer(cfg))
    animator = _perturb(ckpt.build_animator(cfg))
    spec = ckpt.spec_for(cfg)
    norm = ckpt.build_normalizer(cfg).fit(torch.randn(500, spec.dim) * 0.5)
    ckpt.save(d / "renderer.pt", cfg, renderer=renderer, normalizer=norm)
    ckpt.save(d / "animator.pt", cfg, animator=animator, normalizer=norm)
    return d / "renderer.pt", d / "animator.pt"


@pytest.fixture(scope="session")
def engine(tiny_ckpts):
    from tmavatar.runtime.engine import AvatarEngine

    return AvatarEngine(*tiny_ckpts, device="cpu")


@pytest.fixture(scope="session")
def synth_clip():
    rng = np.random.default_rng(1)
    return make_clip(rng, random_identity(rng), 3.0, 128)


@pytest.fixture(scope="session")
def identity(engine, synth_clip):
    return engine.create_identity(synth_clip["frames"][0])
