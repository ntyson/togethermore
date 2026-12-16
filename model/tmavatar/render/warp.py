"""Dense 3D motion from keypoint pairs, and warping of the appearance volume."""

from __future__ import annotations

import torch
import torch.nn as nn
import torch.nn.functional as F

from ..config import RendererConfig
from .blocks import Hourglass3d
from .geometry import make_grid_3d


def gaussian_heatmaps(grid: torch.Tensor, kp: torch.Tensor, variance: float) -> torch.Tensor:
    """grid (D, H, W, 3), kp (B, K, 3) -> (B, K, D, H, W)."""
    diff = grid[None, None] - kp[:, :, None, None, None, :]
    return torch.exp(-0.5 * diff.pow(2).sum(-1) / variance)


class DenseMotion(nn.Module):
    """Predicts a backward flow (driving voxel -> source voxel) as a soft mixture of per-keypoint translations, plus an
    occlusion map telling the generator where it must inpaint (e.g. teeth when the source mouth is closed)."""

    def __init__(self, cfg: RendererConfig):
        super().__init__()
        self.cfg = cfg
        k = cfg.num_kp
        self.compress = nn.Conv3d(cfg.feat_c, cfg.dm_compress, 1)
        self.hourglass = Hourglass3d((k + 1) * (cfg.dm_compress + 1), cfg.dm_channels, cfg.dm_blocks, cfg.dm_max_channels)
        oc = self.hourglass.out_ch
        self.mask = nn.Conv3d(oc, k + 1, 7, 1, 3)
        self.occlusion = nn.Conv2d(oc * cfg.feat_d, 1, 7, 1, 3)

    def forward(self, feat: torch.Tensor, kp_s: torch.Tensor, kp_d: torch.Tensor):
        cfg = self.cfg
        b, _, d, h, w = feat.shape
        if cfg.dm_scale != 1.0:
            hs, ws = int(h * cfg.dm_scale), int(w * cfg.dm_scale)
            small = F.interpolate(feat, size=(d, hs, ws), mode="trilinear", align_corners=False)
        else:
            hs, ws, small = h, w, feat
        f = self.compress(small)
        grid = make_grid_3d(d, hs, ws, device=feat.device, dtype=feat.dtype)
        heat = gaussian_heatmaps(grid, kp_d, cfg.kp_variance) - gaussian_heatmaps(grid, kp_s, cfg.kp_variance)
        heat = torch.cat([heat.new_zeros(b, 1, d, hs, ws), heat], dim=1)  # background channel
        k1 = kp_s.shape[1] + 1
        sparse = grid[None, None] - kp_d[:, :, None, None, None, :] + kp_s[:, :, None, None, None, :]
        sparse = torch.cat([grid[None, None].expand(b, 1, d, hs, ws, 3), sparse], dim=1)  # (B, K+1, D, h, w, 3)
        cc = f.shape[1]
        f_rep = f[:, None].expand(b, k1, cc, d, hs, ws).reshape(b * k1, cc, d, hs, ws)
        deformed = F.grid_sample(f_rep, sparse.reshape(b * k1, d, hs, ws, 3), align_corners=False, padding_mode="border")
        deformed = deformed.view(b, k1, cc, d, hs, ws)
        x = torch.cat([heat[:, :, None], deformed], dim=2).view(b, k1 * (cc + 1), d, hs, ws)
        pred = self.hourglass(x)
        mask = self.mask(pred).softmax(dim=1)  # (B, K+1, D, h, w)
        flow = (mask[..., None] * sparse).sum(dim=1)  # (B, D, h, w, 3)
        occ = torch.sigmoid(self.occlusion(pred.flatten(1, 2)))
        if (hs, ws) != (h, w):
            flow = F.interpolate(flow.permute(0, 4, 1, 2, 3), size=(d, h, w), mode="trilinear", align_corners=False).permute(0, 2, 3, 4, 1)
            occ = F.interpolate(occ, size=(h, w), mode="bilinear", align_corners=False)
        return flow, occ, mask


def warp_volume(feat: torch.Tensor, flow: torch.Tensor) -> torch.Tensor:
    if feat.shape[0] != flow.shape[0]:
        feat = feat.expand(flow.shape[0], *feat.shape[1:])
    return F.grid_sample(feat, flow, align_corners=False, padding_mode="border")
