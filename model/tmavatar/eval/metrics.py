"""Evaluation metrics.

Lip sync is measured in motion space with the trained sync expert (an analogue of SyncNet's LSE-C / LSE-D that needs no
second face model): the offset at which audio and generated motion agree best (should be 0) and the confidence margin
(best minus median agreement over shifts; higher is sharper sync). Image metrics (PSNR, SSIM, mouth-region L1) are for
renderer reconstruction. Motion statistics compare the liveliness of generated motion with real motion (too still looks
dead, too jittery looks broken).

For a release benchmark also run the community metrics on rendered video: SyncNet LSE-C/D, FID/FVD, ArcFace identity
cosine (CSIM) and a blind A/B preference study; see docs/TRAINING.md.
"""

from __future__ import annotations

import numpy as np
import torch
import torch.nn.functional as F

from ..audio.features import LogMel, mel_for_frames
from ..data.datasets import speech_mask
from ..motion.representation import MotionSpec
from ..motion.sync import SyncExpert, sync_curve


# ---------------------------------------------------------------- lip sync


@torch.no_grad()
def sync_metrics(expert: SyncExpert, logmel: LogMel, normalizer, spec: MotionSpec, audio: np.ndarray, motion_raw: np.ndarray | torch.Tensor, max_shift: int = 10, speech_only: bool = True) -> dict:
    """Motion-space lip-sync metrics for one clip.

    audio: float mono 16 kHz aligned with frame 0; motion_raw: (T, D) un-normalised motion (as the renderer consumes it).
    Returns offset (frames; 0 = in sync, positive = the motion leads the audio), confidence (best minus median score
    over shifts), score (agreement at offset 0) and the whole curve.
    """
    dev = next(expert.parameters()).device
    m = torch.as_tensor(np.asarray(motion_raw), dtype=torch.float32, device=dev)
    t = m.shape[0]
    mn = normalizer.to(dev).normalize(m)[:, spec.expression_dims]
    mel = mel_for_frames(logmel.to(dev), torch.as_tensor(np.asarray(audio), dtype=torch.float32, device=dev), 0, t)
    w = torch.from_numpy(speech_mask(np.asarray(audio), t)).float() if speech_only else None
    if w is not None and float(w.sum()) < expert.cfg.window * 4:
        w = None  # (almost) no speech: fall back to every window
    curve = sync_curve(expert, mel, mn, max_shift, w)
    best = int(curve.argmax())
    finite = curve[torch.isfinite(curve)]
    return {
        "offset": best - max_shift,
        "confidence": float(curve[best] - finite.median()) if finite.numel() else 0.0,
        "score": float(curve[max_shift]),
        "curve": [round(float(c), 4) for c in curve],
    }


# ---------------------------------------------------------------- images


def psnr(a: torch.Tensor, b: torch.Tensor) -> float:
    """a, b in [0, 1], any shape."""
    mse = F.mse_loss(a.float(), b.float()).item()
    return float(10 * np.log10(1.0 / max(mse, 1e-10)))


def _gauss(size: int = 11, sigma: float = 1.5, device=None) -> torch.Tensor:
    x = torch.arange(size, dtype=torch.float32, device=device) - size // 2
    g = torch.exp(-(x**2) / (2 * sigma**2))
    g = g / g.sum()
    return (g[:, None] * g[None, :])[None, None]


def ssim(a: torch.Tensor, b: torch.Tensor) -> float:
    """Mean SSIM of (N, C, H, W) images in [0, 1] (per channel, Gaussian window 11 / 1.5)."""
    a, b = a.float(), b.float()
    c = a.shape[1]
    k = _gauss(device=a.device).expand(c, 1, 11, 11)
    mu_a = F.conv2d(a, k, groups=c)
    mu_b = F.conv2d(b, k, groups=c)
    saa = F.conv2d(a * a, k, groups=c) - mu_a**2
    sbb = F.conv2d(b * b, k, groups=c) - mu_b**2
    sab = F.conv2d(a * b, k, groups=c) - mu_a * mu_b
    c1, c2 = 0.01**2, 0.03**2
    s = ((2 * mu_a * mu_b + c1) * (2 * sab + c2)) / ((mu_a**2 + mu_b**2 + c1) * (saa + sbb + c2))
    return float(s.mean())


def region_l1(a: torch.Tensor, b: torch.Tensor, boxes: torch.Tensor) -> float:
    """Mean L1 inside per-image boxes (N, 4) in [0, 1] coordinates (x0, y0, x1, y1)."""
    h, w = a.shape[-2:]
    vals = []
    for i in range(a.shape[0]):
        x0, y0, x1, y1 = boxes[i].tolist()
        xs, xe = int(x0 * w), max(int(x0 * w) + 1, int(x1 * w))
        ys, ye = int(y0 * h), max(int(y0 * h) + 1, int(y1 * h))
        vals.append((a[i, :, ys:ye, xs:xe] - b[i, :, ys:ye, xs:xe]).abs().mean().item())
    return float(np.mean(vals))


# ---------------------------------------------------------------- motion statistics


def motion_stats(motion_raw: np.ndarray, spec: MotionSpec) -> dict:
    """Liveliness and smoothness of a (T, D) motion sequence."""
    m = np.asarray(motion_raw, dtype=np.float64)
    pose = m[:, spec.pose]
    expr = m[:, spec.expression_dims]
    vel = np.diff(m, axis=0)
    acc = np.diff(vel, axis=0)
    return {
        "pose_std_deg": float(pose.std(0).mean()),
        "pose_speed_deg": float(np.abs(np.diff(pose, axis=0)).mean()),
        "expr_std": float(expr.std(0).mean()),
        "expr_speed": float(np.abs(vel[:, spec.expression_dims]).mean()),
        "jerk": float(np.abs(acc[:, spec.expression_dims]).mean()),
    }


def lagged_corr(a: np.ndarray, b: np.ndarray, max_lag: int = 4) -> tuple[float, int]:
    """Best Pearson correlation of two 1-D signals over lags in [-max_lag, max_lag] (positive: b lags a)."""
    best, best_lag = -1.0, 0
    for lag in range(-max_lag, max_lag + 1):
        x = a[max(0, -lag) : len(a) - max(0, lag)]
        y = b[max(0, lag) : len(b) - max(0, -lag)]
        n = min(len(x), len(y))
        if n < 8 or x[:n].std() < 1e-8 or y[:n].std() < 1e-8:
            continue
        c = float(np.corrcoef(x[:n], y[:n])[0, 1])
        if c > best:
            best, best_lag = c, lag
    return best, best_lag
