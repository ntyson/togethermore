"""Regularisers that make the implicit keypoints behave like geometry instead of arbitrary codes."""

from __future__ import annotations

import math

import torch
import torch.nn.functional as F

from ..render.geometry import degrees_to_bin


def random_affine(b: int, device, max_rot: float = 10.0, scale: tuple[float, float] = (0.9, 1.1), max_shift: float = 0.08) -> torch.Tensor:
    """(B, 2, 3) affine matrices mapping output coords -> input coords (``F.affine_grid`` convention)."""
    a = (torch.rand(b, device=device) * 2 - 1) * math.radians(max_rot)
    s = torch.empty(b, device=device).uniform_(*scale)
    t = (torch.rand(b, 2, device=device) * 2 - 1) * max_shift
    theta = torch.zeros(b, 2, 3, device=device)
    theta[:, 0, 0] = s * a.cos()
    theta[:, 0, 1] = -s * a.sin()
    theta[:, 1, 0] = s * a.sin()
    theta[:, 1, 1] = s * a.cos()
    theta[:, :, 2] = t
    return theta


def apply_affine(img: torch.Tensor, theta: torch.Tensor) -> torch.Tensor:
    grid = F.affine_grid(theta, img.shape, align_corners=False)
    return F.grid_sample(img, grid, align_corners=False, padding_mode="reflection")


def equivariance_loss(kp_orig: torch.Tensor, kp_warped: torch.Tensor, theta: torch.Tensor) -> torch.Tensor:
    """Keypoints found on the warped image, mapped back through the warp, must land on the original keypoints (x, y)."""
    xy = kp_warped[..., :2]
    mapped = xy @ theta[:, :, :2].transpose(1, 2) + theta[:, None, :, 2]
    return (mapped - kp_orig[..., :2]).abs().mean()


def keypoint_prior(kp_c: torch.Tensor, min_dist: float = 0.1, depth_target: float = 0.33) -> torch.Tensor:
    """Spread canonical keypoints apart and keep their mean depth near a target (FaceVid2Vid prior)."""
    d2 = torch.cdist(kp_c, kp_c).pow(2)
    k = kp_c.shape[1]
    off = ~torch.eye(k, dtype=torch.bool, device=kp_c.device)
    spread = F.relu(min_dist - d2)[:, off].sum(-1).mean()
    depth = (kp_c[..., 2].mean(-1) - depth_target).abs().mean()
    return spread + depth


def pose_loss(pose_logits: torch.Tensor, pose_pred: torch.Tensor, pose_gt: torch.Tensor, valid: torch.Tensor | None = None) -> torch.Tensor:
    """Bin classification + regression against pseudo-ground-truth head pose (from the preprocessing pose estimator)."""
    n = pose_logits.shape[-1]
    ce = F.cross_entropy(pose_logits.flatten(0, 1), degrees_to_bin(pose_gt, n).flatten(), reduction="none").view(pose_gt.shape)
    reg = (pose_pred - pose_gt).abs() / 30.0
    loss = (ce + reg).mean(-1)
    if valid is not None:
        return (loss * valid).sum() / valid.sum().clamp_min(1)
    return loss.mean()
