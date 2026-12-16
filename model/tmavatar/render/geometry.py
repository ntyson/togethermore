"""3D keypoint geometry.

Coordinates follow ``torch.nn.functional.grid_sample``: (x, y, z) in [-1, 1] where x runs along image width, y along
height and z along the feature volume's depth. A driven keypoint set is

    x_d = s_d * (x_c @ R_d^T + exp_d) + [t_d, 0]

with x_c the source's canonical keypoints (identity), R_d the head rotation, exp_d the expression deformation, s_d the
scale and t_d the in-plane translation. Rotations are Euler angles in degrees: R = Rz(roll) @ Ry(yaw) @ Rx(pitch).
"""

from __future__ import annotations

import math

import torch


def euler_to_rotation(pose_deg: torch.Tensor) -> torch.Tensor:
    """pose (..., 3) = (pitch, yaw, roll) degrees -> rotation matrices (..., 3, 3)."""
    p, y, r = (pose_deg * (math.pi / 180.0)).unbind(-1)
    one, zero = torch.ones_like(p), torch.zeros_like(p)
    cp, sp, cy, sy, cr, sr = p.cos(), p.sin(), y.cos(), y.sin(), r.cos(), r.sin()
    rx = torch.stack([one, zero, zero, zero, cp, -sp, zero, sp, cp], -1).unflatten(-1, (3, 3))
    ry = torch.stack([cy, zero, sy, zero, one, zero, -sy, zero, cy], -1).unflatten(-1, (3, 3))
    rz = torch.stack([cr, -sr, zero, sr, cr, zero, zero, zero, one], -1).unflatten(-1, (3, 3))
    return rz @ ry @ rx


def transform_keypoints(kp_c: torch.Tensor, pose: torch.Tensor, t: torch.Tensor, scale: torch.Tensor, exp: torch.Tensor) -> torch.Tensor:
    """kp_c (B, K, 3), pose (B, 3) deg, t (B, 2), scale (B, 1), exp (B, K, 3) -> (B, K, 3)."""
    rot = euler_to_rotation(pose)
    x = kp_c @ rot.transpose(-1, -2) + exp
    x = x * scale[:, None, :]
    t3 = torch.cat([t, torch.zeros_like(t[:, :1])], dim=-1)
    return x + t3[:, None, :]


def make_grid_3d(d: int, h: int, w: int, device=None, dtype=torch.float32) -> torch.Tensor:
    """Voxel-centre coordinates (d, h, w, 3) in (x, y, z) order, matching grid_sample(align_corners=False)."""

    def axis(n):
        return (torch.arange(n, device=device, dtype=dtype) * 2 + 1) / n - 1

    z, y, x = torch.meshgrid(axis(d), axis(h), axis(w), indexing="ij")
    return torch.stack([x, y, z], dim=-1)


def bins_to_degrees(logits: torch.Tensor) -> torch.Tensor:
    """Expected angle of a softmax over ``n`` 3-degree bins centred on 0 (66 bins -> [-97.5, 97.5])."""
    n = logits.shape[-1]
    idx = torch.arange(n, device=logits.device, dtype=logits.dtype)
    return (logits.softmax(-1) * idx).sum(-1) * 3.0 - (n * 3.0) / 2 + 1.5


def degrees_to_bin(deg: torch.Tensor, n: int) -> torch.Tensor:
    return ((deg + (n * 3.0) / 2 - 1.5) / 3.0).round().long().clamp(0, n - 1)
