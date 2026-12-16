"""Audio encoder: log-mel -> one feature per video frame, each seeing a fixed window of [-left, +right] frames.

The encoder is deliberately local (no convolution padding, no attention): the feature of frame ``t`` depends only on
the mel of frames ``t - left .. t + right``. Long-range context is the animator's job (it attends over past motion and
the current chunk). Locality makes streaming exact: a chunk computed live is bit-for-bit what training computed.
"""

from __future__ import annotations

import torch
import torch.nn as nn

from ..config import AudioConfig


class AudioEncoder(nn.Module):
    def __init__(self, cfg: AudioConfig):
        super().__init__()
        self.cfg = cfg
        m = cfg.mels_per_frame
        self.frame_embed = nn.Sequential(
            nn.Linear(cfg.n_mels * m, cfg.token_dim),
            nn.GELU(),
            nn.Linear(cfg.token_dim, cfg.token_dim),
            nn.LayerNorm(cfg.token_dim),
        )
        w = cfg.window_frames
        self.window_mlp = nn.Sequential(
            nn.Linear(w * cfg.token_dim, 2 * cfg.dim),
            nn.GELU(),
            nn.Linear(2 * cfg.dim, 2 * cfg.dim),
            nn.GELU(),
            nn.Linear(2 * cfg.dim, cfg.dim),
        )
        self.norm = nn.LayerNorm(cfg.dim)

    def tokens(self, mel: torch.Tensor) -> torch.Tensor:
        """(B, n_mels, m * F) -> (B, F, token_dim): one token per 40 ms."""
        b, n, length = mel.shape
        m = self.cfg.mels_per_frame
        f = length // m
        x = mel[:, :, : f * m].reshape(b, n, f, m).permute(0, 2, 1, 3).reshape(b, f, n * m)
        return self.frame_embed(x)

    def forward(self, mel: torch.Tensor) -> torch.Tensor:
        """mel covers frames [t0 - left, t1 + right): (B, n_mels, m * (T + left + right)) -> (B, T, dim)."""
        tok = self.tokens(mel)  # (B, T + L + R, D)
        w = self.cfg.window_frames
        win = tok.unfold(1, w, 1)  # (B, T, D, w)
        win = win.permute(0, 1, 3, 2).flatten(2)  # (B, T, w * D)
        return self.norm(self.window_mlp(win))

    def frames_needed(self, n: int) -> int:
        return n + self.cfg.left_frames + self.cfg.right_frames
