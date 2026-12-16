"""Convolutional building blocks shared by the renderer. GroupNorm everywhere: batch-size independent, so a single
live session renders exactly like a training batch."""

from __future__ import annotations

import torch
import torch.nn as nn
import torch.nn.functional as F


def gn(ch: int) -> nn.GroupNorm:
    for g in (32, 16, 8, 4, 2, 1):
        if ch % g == 0 and ch // g >= 2:
            return nn.GroupNorm(g, ch)
    return nn.GroupNorm(1, ch)


class ConvGNAct2d(nn.Sequential):
    def __init__(self, cin: int, cout: int, k: int = 3, s: int = 1, p: int | None = None):
        super().__init__(nn.Conv2d(cin, cout, k, s, k // 2 if p is None else p), gn(cout), nn.SiLU())


class ResBlock2d(nn.Module):
    def __init__(self, cin: int, cout: int | None = None, stride: int = 1):
        super().__init__()
        cout = cout or cin
        self.n1 = gn(cin)
        self.c1 = nn.Conv2d(cin, cout, 3, stride, 1)
        self.n2 = gn(cout)
        self.c2 = nn.Conv2d(cout, cout, 3, 1, 1)
        self.skip = nn.Identity() if (cin == cout and stride == 1) else nn.Conv2d(cin, cout, 1, stride)

    def forward(self, x):
        h = self.c1(F.silu(self.n1(x)))
        h = self.c2(F.silu(self.n2(h)))
        return self.skip(x) + h


class DownBlock2d(nn.Sequential):
    def __init__(self, cin: int, cout: int):
        super().__init__(nn.Conv2d(cin, cout, 3, 1, 1), gn(cout), nn.SiLU(), nn.AvgPool2d(2))


class ResBlock3d(nn.Module):
    def __init__(self, ch: int):
        super().__init__()
        self.n1 = gn(ch)
        self.c1 = nn.Conv3d(ch, ch, 3, 1, 1)
        self.n2 = gn(ch)
        self.c2 = nn.Conv3d(ch, ch, 3, 1, 1)

    def forward(self, x):
        h = self.c1(F.silu(self.n1(x)))
        h = self.c2(F.silu(self.n2(h)))
        return x + h


class DownBlock3d(nn.Sequential):
    """Halves height and width, keeps depth."""

    def __init__(self, cin: int, cout: int):
        super().__init__(nn.Conv3d(cin, cout, 3, 1, 1), gn(cout), nn.SiLU(), nn.AvgPool3d((1, 2, 2)))


class UpBlock3d(nn.Module):
    def __init__(self, cin: int, cout: int):
        super().__init__()
        self.conv = nn.Conv3d(cin, cout, 3, 1, 1)
        self.norm = gn(cout)

    def forward(self, x):
        x = F.interpolate(x, scale_factor=(1, 2, 2), mode="nearest")
        return F.silu(self.norm(self.conv(x)))


class Hourglass3d(nn.Module):
    """U-Net over (D, H, W) volumes; output is the last decoder features concatenated with the input."""

    def __init__(self, cin: int, base: int, n_blocks: int, max_ch: int):
        super().__init__()
        self.down = nn.ModuleList()
        for i in range(n_blocks):
            a = cin if i == 0 else min(max_ch, base * 2**i)
            self.down.append(DownBlock3d(a, min(max_ch, base * 2 ** (i + 1))))
        self.up = nn.ModuleList()
        for i in reversed(range(n_blocks)):
            a = (1 if i == n_blocks - 1 else 2) * min(max_ch, base * 2 ** (i + 1))
            self.up.append(UpBlock3d(a, min(max_ch, base * 2**i)))
        self.out_ch = base + cin

    def forward(self, x):
        skips = [x]
        for d in self.down:
            skips.append(d(skips[-1]))
        out = skips.pop()
        for u in self.up:
            out = torch.cat([u(out), skips.pop()], dim=1)
        return out


class AdaGN(nn.Module):
    """GroupNorm whose scale/shift come from a conditioning vector (FiLM). Falls back to plain GN when cdim == 0."""

    def __init__(self, ch: int, cdim: int):
        super().__init__()
        self.norm = nn.GroupNorm(gn(ch).num_groups, ch, affine=cdim == 0)
        self.cdim = cdim
        if cdim > 0:
            self.proj = nn.Linear(cdim, 2 * ch)
            nn.init.zeros_(self.proj.weight)
            nn.init.zeros_(self.proj.bias)

    def forward(self, x, c=None):
        h = self.norm(x)
        if self.cdim > 0:
            scale, shift = self.proj(c)[:, :, None, None].chunk(2, dim=1)
            h = h * (1 + scale) + shift
        return h


class ModResBlock2d(nn.Module):
    def __init__(self, ch: int, cdim: int):
        super().__init__()
        self.n1 = AdaGN(ch, cdim)
        self.c1 = nn.Conv2d(ch, ch, 3, 1, 1)
        self.n2 = AdaGN(ch, cdim)
        self.c2 = nn.Conv2d(ch, ch, 3, 1, 1)

    def forward(self, x, c=None):
        h = self.c1(F.silu(self.n1(x, c)))
        h = self.c2(F.silu(self.n2(h, c)))
        return x + h


class SPADE(nn.Module):
    """Spatially-adaptive normalisation from the warped source features: keeps fine appearance detail sharp while
    upsampling."""

    def __init__(self, ch: int, seg_ch: int, hidden: int = 128):
        super().__init__()
        self.norm = nn.GroupNorm(gn(ch).num_groups, ch, affine=False)
        self.shared = nn.Sequential(nn.Conv2d(seg_ch, hidden, 3, 1, 1), nn.SiLU())
        self.gamma = nn.Conv2d(hidden, ch, 3, 1, 1)
        self.beta = nn.Conv2d(hidden, ch, 3, 1, 1)

    def forward(self, x, seg):
        seg = F.interpolate(seg, size=x.shape[-2:], mode="bilinear", align_corners=False)
        a = self.shared(seg)
        return self.norm(x) * (1 + self.gamma(a)) + self.beta(a)


class SPADEResBlock(nn.Module):
    def __init__(self, cin: int, cout: int, seg_ch: int, hidden: int = 128):
        super().__init__()
        mid = min(cin, cout)
        self.n0 = SPADE(cin, seg_ch, hidden)
        self.c0 = nn.Conv2d(cin, mid, 3, 1, 1)
        self.n1 = SPADE(mid, seg_ch, hidden)
        self.c1 = nn.Conv2d(mid, cout, 3, 1, 1)
        self.skip = nn.Identity() if cin == cout else nn.Conv2d(cin, cout, 1, bias=False)

    def forward(self, x, seg):
        h = self.c0(F.leaky_relu(self.n0(x, seg), 0.2))
        h = self.c1(F.leaky_relu(self.n1(h, seg), 0.2))
        return self.skip(x) + h
