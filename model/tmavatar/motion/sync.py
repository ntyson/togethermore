"""Lip-sync expert in motion space.

A contrastive model that scores whether a 200 ms window of expression motion matches a 200 ms window of audio. It is
trained once (Stage B0) and then frozen, and used three ways:

1. as a loss on the animator's predicted clean motion (sharp, in-sync lips),
2. as a metric (motion-space sync confidence) for evaluation,
3. for data cleaning: find each clip's audio/video offset and drop clips that are out of sync.
"""

from __future__ import annotations

import math

import torch
import torch.nn as nn
import torch.nn.functional as F

from ..config import AudioConfig, SyncConfig


class SyncExpert(nn.Module):
    def __init__(self, audio: AudioConfig, cfg: SyncConfig, motion_dims: int):
        super().__init__()
        self.audio_cfg = audio
        self.cfg = cfg
        h = cfg.hidden
        self.audio_net = nn.Sequential(
            nn.Conv1d(audio.n_mels, h, 3, 1, 1),
            nn.GELU(),
            nn.Conv1d(h, h, 3, 2, 1),
            nn.GELU(),
            nn.Conv1d(h, h, 3, 2, 1),
            nn.GELU(),
        )
        self.audio_head = nn.Sequential(nn.Linear(h * 2, h), nn.GELU(), nn.Linear(h, cfg.dim))
        w = cfg.window
        self.motion_net = nn.Sequential(
            nn.Linear(motion_dims * (2 * w - 1), h),
            nn.GELU(),
            nn.Linear(h, h),
            nn.GELU(),
            nn.Linear(h, cfg.dim),
        )
        self.logit_scale = nn.Parameter(torch.tensor(math.log(1 / 0.07)))

    def embed_audio(self, mel: torch.Tensor) -> torch.Tensor:
        """mel (B, n_mels, 4 * window) -> (B, dim), unit norm."""
        f = self.audio_net(mel)
        f = torch.cat([f.mean(-1), f.amax(-1)], dim=-1)
        return F.normalize(self.audio_head(f), dim=-1)

    def embed_motion(self, m: torch.Tensor) -> torch.Tensor:
        """m (B, window, motion_dims) normalised expression motion -> (B, dim), unit norm."""
        vel = m[:, 1:] - m[:, :-1]
        return F.normalize(self.motion_net(torch.cat([m.flatten(1), vel.flatten(1)], dim=-1)), dim=-1)

    def score(self, mel: torch.Tensor, m: torch.Tensor) -> torch.Tensor:
        return (self.embed_audio(mel) * self.embed_motion(m)).sum(-1)

    def contrastive_loss(self, mel: torch.Tensor, m: torch.Tensor, neg_mel: torch.Tensor | None = None) -> tuple[torch.Tensor, dict]:
        """InfoNCE. Negatives: every other clip's audio in the batch plus ``neg_mel`` (B, N, n_mels, L): the same clip's
        audio shifted in time (the hard negatives that teach timing, not just "is someone talking")."""
        a = self.embed_audio(mel)
        v = self.embed_motion(m)
        scale = self.logit_scale.exp().clamp(max=100)
        logits = scale * v @ a.t()  # (B, B)
        if neg_mel is not None:
            b, n = neg_mel.shape[:2]
            an = self.embed_audio(neg_mel.flatten(0, 1)).view(b, n, -1)
            logits = torch.cat([logits, scale * torch.einsum("bd,bnd->bn", v, an)], dim=1)
        target = torch.arange(m.shape[0], device=m.device)
        loss_v = F.cross_entropy(logits, target)
        loss_a = F.cross_entropy(scale * a @ v.t(), target)
        acc = (logits.argmax(1) == target).float().mean()
        return 0.5 * (loss_v + loss_a), {"sync_acc": acc.detach(), "logit_scale": scale.detach()}


def sliding_windows(x: torch.Tensor, window: int, dim: int = 1) -> torch.Tensor:
    """(B, T, D) -> (B, T - window + 1, window, D)."""
    return x.unfold(dim, window, 1).movedim(-1, dim + 1)


@torch.no_grad()
def sync_curve(expert: SyncExpert, mel: torch.Tensor, motion: torch.Tensor, max_shift: int = 15, weights: torch.Tensor | None = None) -> torch.Tensor:
    """Mean audio/motion agreement for every audio shift in [-max_shift, max_shift] (index ``max_shift`` = in sync).

    mel: (n_mels, 4 T) for the clip; motion: (T, motion_dims) normalised expression motion; weights: optional (T,)
    per-frame weight (e.g. a speech mask: silent windows carry no timing information). Shifts that leave too little
    overlap score -inf. Score at shift s compares motion window i with audio window i + s.
    """
    w = expert.cfg.window
    m = expert.audio_cfg.mels_per_frame
    t = motion.shape[0]
    mw = sliding_windows(motion[None], w)[0]  # (T-w+1, w, D)
    ev = expert.embed_motion(mw)
    mel_w = mel.unfold(-1, w * m, m).permute(1, 0, 2)  # (T-w+1, n_mels, w*m)
    ea = expert.embed_audio(mel_w)
    n = min(ev.shape[0], ea.shape[0])
    ww = torch.ones(n, device=ev.device) if weights is None else weights.to(ev.device).float().unfold(0, w, 1).mean(-1)[:n]
    scores = []
    for s in range(-max_shift, max_shift + 1):
        lo, hi = max(0, -s), min(n, n - s)
        wt = ww[lo:hi]
        if hi - lo < max(10, t // 4) or float(wt.sum()) < 1e-6:
            scores.append(float("-inf"))
            continue
        sim = (ev[lo:hi] * ea[lo + s : hi + s]).sum(-1)
        scores.append(float((sim * wt).sum() / wt.sum()))
    return torch.tensor(scores)


@torch.no_grad()
def estimate_offset(expert: SyncExpert, mel: torch.Tensor, motion: torch.Tensor, max_shift: int = 15, weights: torch.Tensor | None = None) -> tuple[int, float]:
    """Best audio shift (in frames) for one clip and the confidence margin (best minus median score).

    A positive offset means audio lags video by that many frames (read audio ``offset`` frames later to align).
    """
    st = sync_curve(expert, mel, motion, max_shift, weights)
    best = int(st.argmax())
    finite = st[torch.isfinite(st)]
    if finite.numel() == 0:
        return 0, 0.0
    return best - max_shift, float(st[best] - finite.median())
