"""Model configuration: one nested dataclass, loadable from YAML, stored inside every checkpoint."""

from __future__ import annotations

import copy
import dataclasses
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml


@dataclass
class AudioConfig:
    sample_rate: int = 16000
    fps: int = 25
    n_fft: int = 512
    win_length: int = 400  # 25 ms
    hop_length: int = 160  # 10 ms -> 4 mel frames per 40 ms video frame
    n_mels: int = 80
    fmin: float = 55.0
    fmax: float = 7600.0
    # Audio context each video frame's feature sees, in video frames.
    left_frames: int = 4  # 160 ms of past audio
    right_frames: int = 3  # 120 ms lookahead (coarticulation: lips move before the sound)
    token_dim: int = 256  # per-40 ms audio token width inside the encoder
    dim: int = 256  # encoder output width

    @property
    def samples_per_frame(self) -> int:
        return self.sample_rate // self.fps

    @property
    def mels_per_frame(self) -> int:
        return self.samples_per_frame // self.hop_length

    @property
    def window_frames(self) -> int:
        return self.left_frames + 1 + self.right_frames


@dataclass
class RendererConfig:
    input_size: int = 256  # image size seen by the encoders
    output_size: int = 512  # rendered image size (power-of-two multiple of input_size // 4)
    num_kp: int = 21  # implicit 3D keypoints
    exp_latent_dim: int = 32  # holistic expression latent (mouth interior, wrinkles, eyes); 0 disables it
    # Appearance encoder -> 3D feature volume (feat_c x feat_d x input/4 x input/4)
    app_channels: int = 64
    feat_c: int = 32
    feat_d: int = 16
    app_res3d: int = 6
    # Motion extractor (CNN backbone + heads)
    mot_channels: tuple[int, ...] = (32, 64, 128, 256, 512)
    pose_bins: int = 66
    # Dense motion network (3D hourglass)
    dm_compress: int = 4
    dm_channels: int = 32
    dm_max_channels: int = 512
    dm_blocks: int = 4
    dm_scale: float = 0.5  # dense motion is estimated at this fraction of the feature resolution, then upsampled
    kp_variance: float = 0.01
    # Generator
    gen_channels: int = 256
    gen_res_blocks: int = 6
    gen_min_channels: int = 32
    spade_hidden: int = 128


@dataclass
class AnimatorConfig:
    dim: int = 512
    depth: int = 10
    heads: int = 8
    mlp_ratio: float = 4.0
    chunk: int = 8  # frames generated per streaming step (320 ms at 25 fps)
    ctx_chunks: int = 8  # how many past chunks the KV cache keeps (2.56 s)
    train_chunks: int = 10  # chunks per training window
    style_tokens: int = 4
    style_depth: int = 2
    style_frames: int = 100  # reference clip length for the style encoder
    ctrl_dim: int = 14  # see tmavatar.motion.representation.Controls
    partner_audio: bool = True  # condition on the other person's audio (listening reactions)
    dropout: float = 0.0
    # Training-time conditioning dropout (classifier-free guidance + robustness)
    p_drop_audio: float = 0.1
    p_drop_style: float = 0.15
    p_drop_ctrl: float = 0.3
    p_drop_partner: float = 0.5
    ctx_noise_max: float = 0.1  # noise augmentation of the clean context (fights exposure bias)
    static_start_prob: float = 0.2  # sometimes start a window from a frozen "photo" context
    # Sampling
    steps: int = 6
    cfg_audio: float = 1.0  # >1 enables classifier-free guidance on audio (2x compute)
    ctx_noise: float = 0.02
    time_shift: float = 1.0


@dataclass
class SyncConfig:
    window: int = 5  # video frames per sync window (200 ms)
    dim: int = 256
    hidden: int = 512


@dataclass
class ModelConfig:
    name: str = "base"
    audio: AudioConfig = field(default_factory=AudioConfig)
    renderer: RendererConfig = field(default_factory=RendererConfig)
    animator: AnimatorConfig = field(default_factory=AnimatorConfig)
    sync: SyncConfig = field(default_factory=SyncConfig)

    def to_dict(self) -> dict[str, Any]:
        return dataclasses.asdict(self)

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "ModelConfig":
        return _build(cls, d or {})

    @classmethod
    def load(cls, path: str | Path) -> "ModelConfig":
        with open(path) as f:
            raw = yaml.safe_load(f) or {}
        base = raw.pop("extends", None)
        if base:
            parent = cls.load(Path(path).parent / base).to_dict()
            raw = _deep_merge(parent, raw)
        return cls.from_dict(raw)

    def replace(self, **overrides: Any) -> "ModelConfig":
        """Return a copy with dotted overrides, e.g. replace(**{"animator.steps": 4})."""
        d = self.to_dict()
        for key, value in overrides.items():
            node = d
            *parents, leaf = key.split(".")
            for p in parents:
                node = node[p]
            node[leaf] = value
        return ModelConfig.from_dict(d)


def _deep_merge(a: dict, b: dict) -> dict:
    out = copy.deepcopy(a)
    for k, v in b.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def _build(cls, d: dict):
    kwargs = {}
    names = {f.name: f for f in dataclasses.fields(cls)}
    for k, v in d.items():
        if k not in names:
            raise KeyError(f"Unknown config key {cls.__name__}.{k}")
        f = names[k]
        sub = f.default_factory if f.default_factory is not dataclasses.MISSING else None  # type: ignore[misc]
        if dataclasses.is_dataclass(sub) and isinstance(v, dict):
            kwargs[k] = _build(sub, v)
        elif isinstance(v, list):
            kwargs[k] = tuple(v)
        else:
            kwargs[k] = v
    return cls(**kwargs)
