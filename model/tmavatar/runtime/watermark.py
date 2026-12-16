"""Invisible provenance watermark for every generated frame.

A keyed pseudo-random +/- pattern of low amplitude is added to luminance. Detection high-passes a frame and correlates
it with the pattern, giving a z-score: unmarked frames score ~N(0, 1), marked frames score far higher, and it survives
JPEG / H.264 compression. This lets TogetherMore (or a platform it partners with) verify that a video came from its
avatar system. It is a provenance aid, not tamper-proof DRM.
"""

from __future__ import annotations

import numpy as np


class Watermarker:
    def __init__(self, key: int, strength: float = 2.0):
        self.key = key
        self.strength = strength
        self._cache: dict[tuple[int, int], np.ndarray] = {}

    def pattern(self, h: int, w: int) -> np.ndarray:
        if (h, w) not in self._cache:
            block = max(1, min(h, w) // 128)
            rng = np.random.default_rng(self.key)
            p = rng.choice(np.array([-1.0, 1.0], dtype=np.float32), size=(-(-h // block), -(-w // block)))
            self._cache[(h, w)] = np.kron(p, np.ones((block, block), dtype=np.float32))[:h, :w]
        return self._cache[(h, w)]

    def apply(self, frame: np.ndarray) -> np.ndarray:
        p = self.pattern(*frame.shape[:2])[..., None] * self.strength
        return np.clip(frame.astype(np.float32) + p, 0, 255).astype(np.uint8)

    def detect(self, frame: np.ndarray) -> float:
        """z-score of the watermark in ``frame`` (> 5 means present)."""
        y = frame.astype(np.float32) @ np.array([0.299, 0.587, 0.114], dtype=np.float32)
        hp = y - _box_blur(y, 3)
        p = self.pattern(*y.shape)
        p = p - _box_blur(p, 3)
        num = float((hp * p).sum())
        den = float(np.sqrt((hp**2).sum() * (p**2).sum() / hp.size) + 1e-6)
        block = max(1, min(y.shape) // 128)  # neighbouring pixels share a sign inside a block
        return num / den / block


def _box_blur(x: np.ndarray, r: int) -> np.ndarray:
    k = 2 * r + 1
    pad = np.pad(x, r, mode="edge")
    c = pad.cumsum(0).cumsum(1)
    c = np.pad(c, ((1, 0), (1, 0)))
    return (c[k:, k:] - c[:-k, k:] - c[k:, :-k] + c[:-k, :-k]) / (k * k)
