"""Flat per-frame motion vectors (what the animator generates) and conditioning controls."""

from __future__ import annotations

import numpy as np
import torch
import torch.nn as nn

from ..render.encoders import Motion


class MotionSpec:
    """Layout of one frame: [pose(3) | t(2) | scale(1) | exp(3K) | z(E)]."""

    def __init__(self, num_kp: int, exp_latent_dim: int):
        self.num_kp = num_kp
        self.exp_latent_dim = exp_latent_dim
        k3 = 3 * num_kp
        self.pose = slice(0, 3)
        self.t = slice(3, 5)
        self.scale = slice(5, 6)
        self.exp = slice(6, 6 + k3)
        self.z = slice(6 + k3, 6 + k3 + exp_latent_dim)
        self.dim = 6 + k3 + exp_latent_dim

    @property
    def expression_dims(self) -> list[int]:
        """Dims the lip-sync expert looks at (expression deformation + latent; not head pose)."""
        return list(range(self.exp.start, self.z.stop))

    def pack(self, m: Motion) -> torch.Tensor:
        return torch.cat([m.pose, m.t, m.scale, m.exp.flatten(1), m.z], dim=-1)

    def unpack(self, x: torch.Tensor) -> Motion:
        lead = x.shape[:-1]
        return Motion(
            pose=x[..., self.pose],
            t=x[..., self.t],
            scale=x[..., self.scale],
            exp=x[..., self.exp].reshape(*lead, self.num_kp, 3),
            z=x[..., self.z],
        )


class MotionNormalizer(nn.Module):
    """Per-dimension standardisation, estimated over the training set and saved with every Stage B checkpoint."""

    def __init__(self, dim: int):
        super().__init__()
        self.register_buffer("mean", torch.zeros(dim))
        self.register_buffer("std", torch.ones(dim))

    @torch.no_grad()
    def fit(self, x: torch.Tensor | np.ndarray, min_std: float = 1e-3) -> "MotionNormalizer":
        x = torch.as_tensor(np.asarray(x), dtype=torch.float32).reshape(-1, self.mean.numel())
        self.mean.copy_(x.mean(0))
        self.std.copy_(x.std(0).clamp_min(min_std))
        return self

    def normalize(self, x: torch.Tensor) -> torch.Tensor:
        return (x - self.mean) / self.std

    def denormalize(self, x: torch.Tensor) -> torch.Tensor:
        return x * self.std + self.mean


EMOTIONS = ("neutral", "happy", "sad", "angry", "surprised", "fearful", "disgusted", "contempt")
CTRL_DIM = len(EMOTIONS) + 6  # emotion(8) | emotion_known | head_intensity | head_known | gaze(2) | gaze_known


def make_controls(
    emotion: str | None = None,
    emotion_intensity: float = 1.0,
    head_intensity: float | None = None,
    gaze: tuple[float, float] | None = None,
) -> torch.Tensor:
    """Build the control vector. Anything left as None is "unknown" and the model infers it from audio and style.

    head_intensity: 1.0 is the dataset average amount of head movement; 0.5 is calmer, 2.0 livelier.
    gaze: (yaw, pitch) in degrees relative to the camera.
    """
    c = torch.zeros(CTRL_DIM)
    n = len(EMOTIONS)
    if emotion is not None:
        c[EMOTIONS.index(emotion)] = float(emotion_intensity)
        c[n] = 1.0
    if head_intensity is not None:
        c[n + 1] = float(np.log(max(head_intensity, 1e-3)))
        c[n + 2] = 1.0
    if gaze is not None:
        c[n + 3] = gaze[0] / 30.0
        c[n + 4] = gaze[1] / 30.0
        c[n + 5] = 1.0
    return c


def head_intensity(pose_deg: torch.Tensor | np.ndarray, reference: float = 0.35) -> float:
    """Mean absolute frame-to-frame head rotation in degrees, relative to ``reference`` (a typical talking-head value)."""
    p = torch.tensor(np.array(pose_deg, dtype=np.float32))
    if p.shape[0] < 2:
        return 1.0
    return float((p[1:] - p[:-1]).abs().mean() / reference)
