"""Log-mel features aligned to video frames.

Alignment: at 16 kHz and 25 fps one video frame is 640 samples. With a 160-sample hop there are exactly 4 mel frames per
video frame, and we shift the analysis window so those 4 frames are centred inside the video frame's 40 ms
(centres at +80, +240, +400, +560 samples). Mel frame ``i`` reads samples ``[160 i - 120, 160 i + 280)``, so the
features for video frames ``[f0, f1)`` need samples ``[640 f0 - 120, 640 f1 + 120)``. That makes feature extraction
purely local, which is what lets the streaming runtime compute exactly what training saw.
"""

from __future__ import annotations

import math

import numpy as np
import torch
import torch.nn as nn

from ..config import AudioConfig


def _hz_to_mel(f: np.ndarray | float) -> np.ndarray:
    return 2595.0 * np.log10(1.0 + np.asarray(f, dtype=np.float64) / 700.0)


def _mel_to_hz(m: np.ndarray) -> np.ndarray:
    return 700.0 * (10.0 ** (np.asarray(m, dtype=np.float64) / 2595.0) - 1.0)


def mel_filterbank(sample_rate: int, n_fft: int, n_mels: int, fmin: float, fmax: float) -> torch.Tensor:
    """Triangular HTK-scale filters with area normalisation. Returns (n_mels, n_fft // 2 + 1)."""
    n_freqs = n_fft // 2 + 1
    freqs = np.linspace(0, sample_rate / 2, n_freqs)
    mel_pts = np.linspace(_hz_to_mel(fmin), _hz_to_mel(fmax), n_mels + 2)
    hz_pts = _mel_to_hz(mel_pts)
    fb = np.zeros((n_mels, n_freqs))
    for i in range(n_mels):
        lo, mid, hi = hz_pts[i], hz_pts[i + 1], hz_pts[i + 2]
        up = (freqs - lo) / max(mid - lo, 1e-9)
        down = (hi - freqs) / max(hi - mid, 1e-9)
        fb[i] = np.maximum(0.0, np.minimum(up, down)) * (2.0 / (hi - lo))
    return torch.from_numpy(fb).float()


class LogMel(nn.Module):
    """Waveform (B, N) in [-1, 1] -> normalised log-mel (B, n_mels, frames)."""

    def __init__(self, cfg: AudioConfig):
        super().__init__()
        self.cfg = cfg
        assert cfg.samples_per_frame % cfg.hop_length == 0, "hop must divide the samples per video frame"
        self.pad = cfg.win_length // 2 - cfg.hop_length // 2  # 120 at defaults
        self.register_buffer("fb", mel_filterbank(cfg.sample_rate, cfg.n_fft, cfg.n_mels, cfg.fmin, cfg.fmax), persistent=False)
        self.register_buffer("window", torch.hann_window(cfg.win_length), persistent=False)

    @property
    def right_pad(self) -> int:
        return self.cfg.win_length - self.cfg.hop_length - self.pad  # 120 at defaults

    def forward(self, wav: torch.Tensor, padded: bool = False) -> torch.Tensor:
        """``padded=False``: zero-pad the segment ends. ``padded=True``: ``wav`` already carries real audio context on
        each side (``mel_for_frames`` builds that), so the result has exactly 4 mel frames per video frame."""
        if wav.dim() == 1:
            wav = wav[None]
        c = self.cfg
        if not padded:
            wav = torch.nn.functional.pad(wav, (self.pad, self.right_pad))
        frames = wav.unfold(-1, c.win_length, c.hop_length)  # (B, F, win)
        frames = frames * self.window
        spec = torch.fft.rfft(frames, n=c.n_fft, dim=-1)
        power = spec.real.pow(2) + spec.imag.pow(2)  # (B, F, n_freqs)
        mel = torch.matmul(power, self.fb.t()).transpose(1, 2)  # (B, n_mels, F)
        return normalize_log_mel(mel)


def normalize_log_mel(mel: torch.Tensor) -> torch.Tensor:
    return (torch.log10(mel.clamp_min(1e-5)) + 1.0) / 3.0


def mel_segment_samples(cfg: AudioConfig, f0: int, f1: int) -> tuple[int, int]:
    """Sample range needed (with context) for the mel of video frames [f0, f1)."""
    pad = cfg.win_length // 2 - cfg.hop_length // 2
    right = cfg.win_length - cfg.hop_length - pad
    return f0 * cfg.samples_per_frame - pad, f1 * cfg.samples_per_frame + right


def take_samples(audio: np.ndarray | torch.Tensor, start: int, end: int, offset: int = 0):
    """Slice ``audio`` (whose first sample has absolute index ``offset``) to [start, end), zero-filling outside."""
    n = end - start
    is_t = isinstance(audio, torch.Tensor)
    out = torch.zeros(n, dtype=audio.dtype, device=audio.device) if is_t else np.zeros(n, dtype=np.float32)
    a0 = max(start, offset)
    a1 = min(end, offset + len(audio))
    if a1 > a0:
        out[a0 - start : a1 - start] = audio[a0 - offset : a1 - offset]
    return out


def mel_for_frames(logmel: LogMel, audio: torch.Tensor, f0: int, f1: int, offset: int = 0) -> torch.Tensor:
    """Log-mel (n_mels, 4 * (f1 - f0)) for video frames [f0, f1) of a mono timeline ``audio`` starting at ``offset``."""
    s0, s1 = mel_segment_samples(logmel.cfg, f0, f1)
    seg = take_samples(audio, s0, s1, offset)
    return logmel(seg[None], padded=True)[0]


def pcm16_to_float(data: bytes | bytearray | memoryview) -> np.ndarray:
    return np.frombuffer(bytes(data), dtype="<i2").astype(np.float32) / 32768.0


def float_to_pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()


def frames_for_samples(cfg: AudioConfig, n_samples: int) -> int:
    return int(math.ceil(n_samples / cfg.samples_per_frame))
