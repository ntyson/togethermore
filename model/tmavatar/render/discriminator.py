"""Multi-scale patch discriminator (hinge GAN) with intermediate features for feature matching."""

from __future__ import annotations

import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.nn.utils.parametrizations import spectral_norm


class PatchDiscriminator(nn.Module):
    def __init__(self, cin: int = 3, base: int = 64, n_layers: int = 4, max_ch: int = 512):
        super().__init__()
        self.blocks = nn.ModuleList()
        a = cin
        for i in range(n_layers):
            b = min(max_ch, base * 2**i)
            stride = 2 if i < n_layers - 1 else 1
            self.blocks.append(nn.Sequential(spectral_norm(nn.Conv2d(a, b, 4, stride, 1)), nn.LeakyReLU(0.2)))
            a = b
        self.out = spectral_norm(nn.Conv2d(a, 1, 4, 1, 1))

    def forward(self, x):
        feats = []
        for blk in self.blocks:
            x = blk(x)
            feats.append(x)
        return self.out(x), feats


class MultiScaleDiscriminator(nn.Module):
    def __init__(self, scales: tuple[float, ...] = (1.0, 0.5), **kw):
        super().__init__()
        self.scales = scales
        self.discs = nn.ModuleList([PatchDiscriminator(**kw) for _ in scales])

    def forward(self, x: torch.Tensor):
        x = x * 2 - 1
        outs = []
        for s, d in zip(self.scales, self.discs):
            xi = x if s == 1.0 else F.interpolate(x, scale_factor=s, mode="bilinear", align_corners=False, antialias=True)
            outs.append(d(xi))
        return outs  # list of (logits, feats)
