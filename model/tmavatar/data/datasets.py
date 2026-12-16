"""Datasets over preprocessed clips.

Clip layout (written by ``tmavatar.data.preprocess`` for real video, ``tmavatar.data.synthetic`` for the toy set)::

    <root>/index.json                   [{"clip", "num_frames", "identity"}, ...]
    <root>/<clip>/frames/000000.jpg     fixed-crop face frames at 25 fps
    <root>/<clip>/audio.wav             16 kHz mono PCM16, aligned to frame 0
    <root>/<clip>/meta.json             fps, num_frames, identity, optional per-frame pose / mouth_box / eye_box, emotion
    <root>/<clip>/motion.npy            (after Stage A) raw motion per frame, written by tmavatar.train.extract_motion
"""

from __future__ import annotations

import json
import random
import wave
from functools import lru_cache
from pathlib import Path

import numpy as np
import torch
from PIL import Image
from torch.utils.data import Dataset

from ..audio.features import mel_segment_samples, take_samples
from ..config import ModelConfig
from ..motion.representation import CTRL_DIM, EMOTIONS, MotionSpec, head_intensity


def read_wav(path: str | Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        assert w.getsampwidth() == 2, "expected PCM16"
        sr, ch = w.getframerate(), w.getnchannels()
        data = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        data = data.reshape(-1, ch).mean(1)
    if sr != 16000:
        raise ValueError(f"{path}: expected 16 kHz audio, got {sr}")
    return data


def load_index(root: str | Path, min_frames: int = 0) -> list[dict]:
    root = Path(root)
    idx_path = root / "index.json"
    if idx_path.exists():
        items = json.loads(idx_path.read_text())
    else:
        items = []
        for meta in sorted(root.glob("*/meta.json")):
            m = json.loads(meta.read_text())
            items.append({"clip": meta.parent.name, "num_frames": m["num_frames"], "identity": m.get("identity", meta.parent.name)})
    # clips that tmavatar.eval.sync_filter marked as out of sync stay listed (for the report) but are skipped
    return [dict(it, root=str(root)) for it in items if it["num_frames"] >= min_frames and it.get("keep", True)]


def load_index_multi(roots: list[str], min_frames: int = 0) -> list[dict]:
    out = []
    for r in roots:
        out += load_index(r, min_frames)
    return out


@lru_cache(maxsize=4096)
def _meta(clip_dir: str) -> dict:
    return json.loads((Path(clip_dir) / "meta.json").read_text())


def clip_dir(item: dict) -> Path:
    return Path(item["root"]) / item["clip"]


def av_shift(item: dict, samples_per_frame: int = 640) -> int:
    """Audio sample shift that aligns a clip, from the ``av_offset`` (frames) written by tmavatar.eval.sync_filter."""
    return int(item.get("av_offset", 0)) * samples_per_frame


def load_frame(item: dict, i: int, size: int) -> torch.Tensor:
    img = Image.open(clip_dir(item) / "frames" / f"{i:06d}.jpg").convert("RGB")
    if img.size != (size, size):
        img = img.resize((size, size), Image.BICUBIC)
    return torch.from_numpy(np.asarray(img, dtype=np.uint8).copy()).permute(2, 0, 1).float() / 255.0


def _color_jitter(imgs: list[torch.Tensor], rng: random.Random, strength: float = 0.08) -> list[torch.Tensor]:
    gain = torch.tensor([1 + rng.uniform(-strength, strength) for _ in range(3)]).view(3, 1, 1)
    bias = rng.uniform(-strength, strength) * 0.5
    return [(im * gain + bias).clamp(0, 1) for im in imgs]


class RendererPairs(Dataset):
    """Stage A: (source, driving) frame pairs from the same clip, plus optional pose / region supervision."""

    def __init__(self, items: list[dict], cfg: ModelConfig, length: int = 100_000, min_gap: int = 5, flip: bool = True, seed: int = 0):
        self.items = [it for it in items if it["num_frames"] > min_gap + 1]
        self.cfg = cfg
        self.length = length
        self.min_gap = min_gap
        self.flip = flip
        self.seed = seed
        weights = np.array([it["num_frames"] for it in self.items], dtype=np.float64)
        self.p = weights / weights.sum()

    def __len__(self):
        return self.length

    def __getitem__(self, idx):
        rng = random.Random((self.seed, idx, torch.initial_seed()).__hash__())
        it = self.items[int(np.random.default_rng(rng.getrandbits(32)).choice(len(self.items), p=self.p))]
        n = it["num_frames"]
        s = rng.randrange(n)
        d = rng.randrange(n)
        while abs(d - s) < self.min_gap:
            d = rng.randrange(n)
        rc = self.cfg.renderer
        src = load_frame(it, s, rc.input_size)
        drv_out = load_frame(it, d, rc.output_size)
        drv_in = drv_out if rc.output_size == rc.input_size else torch.nn.functional.interpolate(drv_out[None], size=(rc.input_size,) * 2, mode="bilinear", antialias=True, align_corners=False)[0]
        src, drv_in, drv_out = _color_jitter([src, drv_in, drv_out], rng)
        meta = _meta(str(clip_dir(it)))
        out = {"source": src, "driving": drv_in, "target": drv_out}
        flip = self.flip and rng.random() < 0.5
        for key in ("mouth_box", "eye_box"):
            box = torch.tensor(meta[key][d], dtype=torch.float32) if meta.get(key) else torch.tensor([0.0, 0.0, 1.0, 1.0])
            if flip:
                box = torch.stack([1 - box[2], box[1], 1 - box[0], box[3]])
            out[key] = box
            out[key + "_valid"] = torch.tensor(1.0 if meta.get(key) else 0.0)
        if meta.get("pose"):
            pose = torch.tensor(meta["pose"][d], dtype=torch.float32)
            if flip:
                pose = pose * torch.tensor([1.0, -1.0, -1.0])  # mirroring negates yaw and roll
            out["pose"], out["pose_valid"] = pose, torch.tensor(1.0)
        else:
            out["pose"], out["pose_valid"] = torch.zeros(3), torch.tensor(0.0)
        if flip:
            for k in ("source", "driving", "target"):
                out[k] = out[k].flip(-1)
        return out


def emotion_ctrl(meta: dict, pose_window: np.ndarray | None) -> torch.Tensor:
    c = torch.zeros(CTRL_DIM)
    n = len(EMOTIONS)
    emo = meta.get("emotion")
    if emo in EMOTIONS:
        c[EMOTIONS.index(emo)] = float(meta.get("emotion_intensity", 1.0))
        c[n] = 1.0
    if pose_window is not None:
        c[n + 1] = float(np.log(max(head_intensity(pose_window), 1e-3)))
        c[n + 2] = 1.0
    return c


def speech_mask(audio: np.ndarray, frames: int, spf: int = 640, thresh_db: float = -40.0) -> np.ndarray:
    """Per-frame energy VAD relative to the clip's loudest frame."""
    a = audio[: frames * spf]
    if len(a) < frames * spf:
        a = np.pad(a, (0, frames * spf - len(a)))
    e = 10 * np.log10(np.mean(a.reshape(frames, spf) ** 2, axis=1) + 1e-10)
    return (e > e.max() + thresh_db).astype(np.float32)


class _AudioCache:
    def __init__(self, maxsize: int = 256):
        self.maxsize = maxsize
        self.d: dict[str, np.ndarray] = {}

    def get(self, path: Path) -> np.ndarray:
        k = str(path)
        if k not in self.d:
            if len(self.d) >= self.maxsize:
                self.d.pop(next(iter(self.d)))
            self.d[k] = read_wav(path)
        return self.d[k]


class MotionWindows(Dataset):
    """Stage B: windows of normalised motion with the matching raw audio (mel is computed on the GPU in the loop)."""

    def __init__(self, items: list[dict], cfg: ModelConfig, normalizer, length: int = 100_000, seed: int = 0, gain_db: float = 6.0):
        a = cfg.animator
        self.t = a.chunk * a.train_chunks
        self.items = [it for it in items if it["num_frames"] >= self.t + 2 and (clip_dir(it) / "motion.npy").exists()]
        if not self.items:
            raise ValueError("no clips with motion.npy long enough; run tmavatar.train.extract_motion first")
        self.cfg = cfg
        self.norm_mean = normalizer.mean.cpu().numpy()
        self.norm_std = normalizer.std.cpu().numpy()
        self.spec = MotionSpec(cfg.renderer.num_kp, cfg.renderer.exp_latent_dim)
        self.length = length
        self.seed = seed
        self.gain_db = gain_db
        self.audio = _AudioCache()
        self.by_identity: dict[str, list[dict]] = {}
        for it in self.items:
            self.by_identity.setdefault(it["identity"], []).append(it)
        w = np.array([it["num_frames"] for it in self.items], dtype=np.float64)
        self.p = w / w.sum()

    def __len__(self):
        return self.length

    def _motion(self, it):
        return np.load(clip_dir(it) / "motion.npy", mmap_mode="r")

    def _audio_segment(self, audio: np.ndarray, f0: int, f1: int, rng: random.Random, shift: int = 0) -> torch.Tensor:
        ac = self.cfg.audio
        s0, s1 = mel_segment_samples(ac, f0 - ac.left_frames, f1 + ac.right_frames)
        seg = take_samples(audio, s0 + shift, s1 + shift)
        seg = seg * (10 ** (rng.uniform(-self.gain_db, self.gain_db) / 20))
        if rng.random() < 0.5:
            seg = seg + np.random.default_rng(rng.getrandbits(32)).standard_normal(len(seg)).astype(np.float32) * 10 ** (rng.uniform(-75, -45) / 20)
        return torch.from_numpy(np.clip(seg, -1, 1).astype(np.float32))

    def __getitem__(self, idx):
        rng = random.Random((self.seed, idx, torch.initial_seed()).__hash__())
        it = self.items[int(np.random.default_rng(rng.getrandbits(32)).choice(len(self.items), p=self.p))]
        n, t = it["num_frames"], self.t
        motion = self._motion(it)
        n = min(n, len(motion))
        t0 = rng.randrange(0, n - t + 1)
        x = (np.asarray(motion[t0 : t0 + t]) - self.norm_mean) / self.norm_std
        audio = self.audio.get(clip_dir(it) / "audio.wav")
        shift = av_shift(it, self.cfg.audio.samples_per_frame)
        meta = _meta(str(clip_dir(it)))

        # Source state: a frame of the same clip outside the window when possible (it plays the role of the photo).
        outside = [f for f in (rng.randrange(0, max(1, t0)), rng.randrange(min(n - 1, t0 + t), n)) if not (t0 <= f < t0 + t)]
        sf = rng.choice(outside) if outside else rng.randrange(n)
        src = (np.asarray(motion[sf]) - self.norm_mean) / self.norm_std

        # Style reference: another stretch of the same person (other clip of the identity if available).
        sl = self.cfg.animator.style_frames
        pool = self.by_identity.get(it["identity"], [it])
        ref_it = rng.choice(pool)
        ref_m = self._motion(ref_it)
        rn = len(ref_m)
        if ref_it is it and n - t >= sl // 2:
            cands = [(0, t0), (t0 + t, n)]
            a0, a1 = max(cands, key=lambda c: c[1] - c[0])
        else:
            a0, a1 = 0, rn
        r0 = a0 + rng.randrange(0, max(1, a1 - a0 - sl + 1))
        ref = (np.asarray(ref_m[r0 : min(a1, r0 + sl)]) - self.norm_mean) / self.norm_std
        valid = np.zeros(sl, dtype=bool)
        valid[: len(ref)] = True
        ref = np.pad(ref, ((0, sl - len(ref)), (0, 0)))

        pose = np.asarray(motion[t0 : t0 + t])[:, self.spec.pose]
        out = {
            "motion": torch.from_numpy(x.astype(np.float32)),
            "audio": self._audio_segment(audio, t0, t0 + t, rng, shift),
            "src": torch.from_numpy(src.astype(np.float32)),
            "style": torch.from_numpy(ref.astype(np.float32)),
            "style_valid": torch.from_numpy(valid),
            "ctrl": emotion_ctrl(meta, pose),
            "speech_mask": torch.from_numpy(speech_mask(take_samples(audio, t0 * 640 + shift, (t0 + t) * 640 + shift), t)),
        }
        partner = clip_dir(it) / "partner.wav"
        if partner.exists():
            out["partner_audio"] = self._audio_segment(self.audio.get(partner), t0, t0 + t, rng, shift)
        return out


class SyncWindows(Dataset):
    """Stage B0: (audio window, expression-motion window) positives plus time-shifted hard negatives."""

    def __init__(self, items: list[dict], cfg: ModelConfig, normalizer, length: int = 100_000, negatives: int = 6, min_shift: int = 3, max_shift: int = 15, seed: int = 0):
        self.w = cfg.sync.window
        self.items = [it for it in items if it["num_frames"] >= self.w + 2 * max_shift + 2 and (clip_dir(it) / "motion.npy").exists()]
        if not self.items:
            raise ValueError("no clips with motion.npy; run tmavatar.train.extract_motion first")
        self.cfg = cfg
        self.spec = MotionSpec(cfg.renderer.num_kp, cfg.renderer.exp_latent_dim)
        self.dims = self.spec.expression_dims
        self.mean = normalizer.mean.cpu().numpy()[self.dims]
        self.std = normalizer.std.cpu().numpy()[self.dims]
        self.length, self.negatives, self.min_shift, self.max_shift, self.seed = length, negatives, min_shift, max_shift, seed
        self.audio = _AudioCache()
        w = np.array([it["num_frames"] for it in self.items], dtype=np.float64)
        self.p = w / w.sum()

    def __len__(self):
        return self.length

    def _seg(self, audio, f, shift: int = 0):
        ac = self.cfg.audio
        s0, s1 = mel_segment_samples(ac, f, f + self.w)
        return torch.from_numpy(take_samples(audio, s0 + shift, s1 + shift))

    def __getitem__(self, idx):
        rng = random.Random((self.seed, idx, torch.initial_seed()).__hash__())
        it = self.items[int(np.random.default_rng(rng.getrandbits(32)).choice(len(self.items), p=self.p))]
        motion = np.load(clip_dir(it) / "motion.npy", mmap_mode="r")
        n = min(it["num_frames"], len(motion))
        audio = self.audio.get(clip_dir(it) / "audio.wav")
        shift = av_shift(it, self.cfg.audio.samples_per_frame)
        if shift:
            audio = take_samples(audio, shift, shift + len(audio))
        sm = speech_mask(audio, n)
        # prefer windows with speech: silent windows are trivially "in sync" and teach nothing
        for _ in range(8):
            f = rng.randrange(self.max_shift, n - self.w - self.max_shift)
            if sm[f : f + self.w].mean() > 0.5:
                break
        m = (np.asarray(motion[f : f + self.w])[:, self.dims] - self.mean) / self.std
        negs = []
        for _ in range(self.negatives):
            s = rng.randint(self.min_shift, self.max_shift) * rng.choice((-1, 1))
            negs.append(self._seg(audio, f + s))
        return {"audio": self._seg(audio, f), "motion": torch.from_numpy(m.astype(np.float32)), "neg_audio": torch.stack(negs)}
