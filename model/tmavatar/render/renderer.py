"""Stage A: the face renderer. One photo in, any motion out."""

from __future__ import annotations

from dataclasses import dataclass

import torch
import torch.nn as nn
import torch.nn.functional as F

from ..config import RendererConfig
from .encoders import AppearanceEncoder, Motion, MotionExtractor
from .generator import Generator
from .warp import DenseMotion, warp_volume


@dataclass
class Source:
    """Everything the renderer needs about an identity. Computed once per photo and cached for every session."""

    feat: torch.Tensor  # (B, C, D, h, w) appearance volume
    motion: Motion  # the photo's own motion (kp_c is the identity's canonical keypoints)
    kp: torch.Tensor  # (B, K, 3) the photo's driven keypoints

    def to(self, device=None, dtype=None) -> "Source":
        m = self.motion
        conv = lambda t: None if t is None else t.to(device=device, dtype=dtype if t.is_floating_point() else None)  # noqa: E731
        return Source(conv(self.feat), Motion(conv(m.pose), conv(m.t), conv(m.scale), conv(m.exp), conv(m.z), conv(m.kp_c)), conv(self.kp))


class FaceRenderer(nn.Module):
    def __init__(self, cfg: RendererConfig):
        super().__init__()
        self.cfg = cfg
        self.appearance = AppearanceEncoder(cfg)
        self.motion = MotionExtractor(cfg)
        self.dense_motion = DenseMotion(cfg)
        self.generator = Generator(cfg)

    def prep(self, img: torch.Tensor) -> torch.Tensor:
        s = self.cfg.input_size
        if img.shape[-1] != s or img.shape[-2] != s:
            img = F.interpolate(img, size=(s, s), mode="bilinear", align_corners=False, antialias=True)
        return img

    def encode_source(self, img: torch.Tensor) -> Source:
        img = self.prep(img)
        motion = self.motion(img)
        return Source(feat=self.appearance(img), motion=motion, kp=motion.keypoints())

    def extract_motion(self, img: torch.Tensor) -> Motion:
        return self.motion(self.prep(img))

    def render(self, src: Source, drive: Motion, return_aux: bool = False):
        """Render ``drive`` (B frames) on ``src`` (batch 1 or B)."""
        b = drive.pose.shape[0]
        kp_c = src.motion.kp_c.expand(b, -1, -1)
        kp_s = src.kp.expand(b, -1, -1)
        kp_d = drive.keypoints(kp_c)
        feat = src.feat.expand(b, *src.feat.shape[1:])
        flow, occ, mask = self.dense_motion(feat, kp_s, kp_d)
        out = self.generator(warp_volume(feat, flow), occ, drive.z)
        if return_aux:
            return out, {"kp_d": kp_d, "kp_s": kp_s, "flow": flow, "occlusion": occ, "mask": mask}
        return out

    def forward(self, source: torch.Tensor, driving: torch.Tensor):
        """Self-reenactment for training: returns the prediction, both motions and aux tensors."""
        src = self.encode_source(source)
        drive = self.extract_motion(driving)
        out, aux = self.render(src, drive, return_aux=True)
        return out, src, drive, aux
