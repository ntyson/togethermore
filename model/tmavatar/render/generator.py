"""Decoder: warped appearance volume -> image, modulated by the expression latent and SPADE-conditioned on the warped
features while it upsamples."""

from __future__ import annotations

import math

import torch
import torch.nn as nn
import torch.nn.functional as F

from ..config import RendererConfig
from .blocks import ModResBlock2d, SPADEResBlock


class Generator(nn.Module):
    def __init__(self, cfg: RendererConfig):
        super().__init__()
        self.cfg = cfg
        cin = cfg.feat_c * cfg.feat_d
        c = cfg.gen_channels
        self.inp = nn.Conv2d(cin, c, 3, 1, 1)
        self.res = nn.ModuleList([ModResBlock2d(c, cfg.exp_latent_dim) for _ in range(cfg.gen_res_blocks)])
        feat_size = cfg.input_size // 4
        n_up = int(round(math.log2(cfg.output_size / feat_size)))
        assert feat_size * 2**n_up == cfg.output_size, "output_size must be input_size/4 times a power of two"
        self.ups = nn.ModuleList()
        a = c
        for _ in range(n_up):
            b = max(cfg.gen_min_channels, a // 2)
            self.ups.append(SPADEResBlock(a, b, seg_ch=c, hidden=cfg.spade_hidden))
            a = b
        self.to_rgb = nn.Conv2d(a, 3, 3, 1, 1)

    def forward(self, warped: torch.Tensor, occ: torch.Tensor, z: torch.Tensor | None) -> torch.Tensor:
        x = self.inp(warped.flatten(1, 2)) * occ
        seg = x
        zc = z if (z is not None and z.shape[-1] > 0) else None
        for blk in self.res:
            x = blk(x, zc)
        for up in self.ups:
            x = up(F.interpolate(x, scale_factor=2, mode="nearest"), seg)
        return torch.sigmoid(self.to_rgb(F.leaky_relu(x, 0.2)))
