"""Stage A encoders: appearance (identity, computed once per photo) and motion (per frame)."""

from __future__ import annotations

from dataclasses import dataclass, fields

import torch
import torch.nn as nn
import torch.nn.functional as F

from ..config import RendererConfig
from .blocks import ConvGNAct2d, DownBlock2d, ResBlock2d, ResBlock3d
from .geometry import bins_to_degrees, transform_keypoints


class AppearanceEncoder(nn.Module):
    """Image (B, 3, S, S) in [0, 1] -> appearance volume (B, feat_c, feat_d, S/4, S/4)."""

    def __init__(self, cfg: RendererConfig):
        super().__init__()
        self.cfg = cfg
        c = cfg.app_channels
        self.stem = ConvGNAct2d(3, c, 7)
        self.down = nn.Sequential(DownBlock2d(c, 2 * c), ResBlock2d(2 * c), DownBlock2d(2 * c, 4 * c), ResBlock2d(4 * c))
        self.to3d = nn.Conv2d(4 * c, cfg.feat_c * cfg.feat_d, 1)
        self.res3d = nn.Sequential(*[ResBlock3d(cfg.feat_c) for _ in range(cfg.app_res3d)])

    def forward(self, img: torch.Tensor) -> torch.Tensor:
        x = self.down(self.stem(img * 2 - 1))
        x = self.to3d(x)
        b, _, h, w = x.shape
        return self.res3d(x.view(b, self.cfg.feat_c, self.cfg.feat_d, h, w))


@dataclass
class Motion:
    """Per-frame motion. ``kp_c`` (identity keypoints) is only meaningful for the source image."""

    pose: torch.Tensor  # (B, 3) pitch, yaw, roll in degrees
    t: torch.Tensor  # (B, 2)
    scale: torch.Tensor  # (B, 1)
    exp: torch.Tensor  # (B, K, 3)
    z: torch.Tensor  # (B, E) holistic expression latent (E may be 0)
    kp_c: torch.Tensor | None = None  # (B, K, 3)
    pose_logits: torch.Tensor | None = None  # (B, 3, bins)

    def keypoints(self, kp_c: torch.Tensor | None = None) -> torch.Tensor:
        kp_c = self.kp_c if kp_c is None else kp_c
        return transform_keypoints(kp_c, self.pose, self.t, self.scale, self.exp)

    def detach(self) -> "Motion":
        return Motion(**{f.name: (getattr(self, f.name).detach() if getattr(self, f.name) is not None else None) for f in fields(self)})

    def index(self, idx) -> "Motion":
        return Motion(**{f.name: (getattr(self, f.name)[idx] if getattr(self, f.name) is not None else None) for f in fields(self)})


class MotionExtractor(nn.Module):
    """Image -> canonical keypoints, head pose, translation, scale, expression deformation and expression latent."""

    def __init__(self, cfg: RendererConfig):
        super().__init__()
        self.cfg = cfg
        ch = cfg.mot_channels
        layers: list[nn.Module] = [ConvGNAct2d(3, ch[0], 7, 2)]
        for a, b in zip(ch[:-1], ch[1:]):
            layers += [ResBlock2d(a, b, stride=2), ResBlock2d(b)]
        self.backbone = nn.Sequential(*layers)
        k, e, hid = cfg.num_kp, cfg.exp_latent_dim, max(256, ch[-1])
        self.trunk = nn.Sequential(nn.Linear(ch[-1] * 2, hid), nn.SiLU(), nn.Linear(hid, hid), nn.SiLU())
        self.kp = nn.Linear(hid, k * 3)
        self.pose = nn.Linear(hid, 3 * cfg.pose_bins)
        self.t = nn.Linear(hid, 2)
        self.scale = nn.Linear(hid, 1)
        self.exp = nn.Linear(hid, k * 3)
        self.z = nn.Linear(hid, e) if e > 0 else None
        for head in (self.t, self.scale, self.exp):
            nn.init.zeros_(head.weight)
            nn.init.zeros_(head.bias)
        nn.init.normal_(self.pose.weight, std=1e-3)
        nn.init.zeros_(self.pose.bias)

    def forward(self, img: torch.Tensor) -> Motion:
        f = self.backbone(img * 2 - 1)
        f = torch.cat([f.mean((2, 3)), f.amax((2, 3))], dim=1)  # mean + max pooling keeps small mouth details
        h = self.trunk(f)
        b, k = img.shape[0], self.cfg.num_kp
        logits = self.pose(h).view(b, 3, self.cfg.pose_bins)
        return Motion(
            pose=bins_to_degrees(logits),
            t=self.t(h),
            scale=torch.exp(0.5 * torch.tanh(self.scale(h))),
            exp=self.exp(h).view(b, k, 3),
            z=self.z(h) if self.z is not None else h.new_zeros(b, 0),
            kp_c=torch.tanh(self.kp(h)).view(b, k, 3),
            pose_logits=logits,
        )


def affine_crop(img: torch.Tensor, boxes: torch.Tensor, size: int) -> torch.Tensor:
    """Differentiable crops. boxes (B, 4) as normalised (x0, y0, x1, y1) in [0, 1] -> (B, C, size, size)."""
    x0, y0, x1, y1 = boxes.unbind(-1)
    theta = torch.zeros(img.shape[0], 2, 3, device=img.device, dtype=img.dtype)
    theta[:, 0, 0] = x1 - x0
    theta[:, 0, 2] = x0 + x1 - 1
    theta[:, 1, 1] = y1 - y0
    theta[:, 1, 2] = y0 + y1 - 1
    grid = F.affine_grid(theta, (img.shape[0], img.shape[1], size, size), align_corners=False)
    return F.grid_sample(img, grid, align_corners=False, padding_mode="border")
