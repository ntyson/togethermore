"""The avatar engine: loaded models + identity creation + session factory. One per GPU process."""

from __future__ import annotations

import contextlib
import copy
import threading
from collections import OrderedDict
from pathlib import Path

import numpy as np
import torch

from .. import checkpoint as ckpt
from ..audio.features import LogMel
from .identity import Identity, build_identity
from .watermark import Watermarker


class AvatarEngine:
    def __init__(self, renderer_ckpt: str | Path, animator_ckpt: str | Path, device: str | None = None, watermark_key: int | None = 0x746D61, max_personal_renderers: int = 8):
        self.device = torch.device(device or ("cuda" if torch.cuda.is_available() else "cpu"))
        bundle = ckpt.load_bundle(renderer_ckpt, animator_ckpt).to(self.device)
        if bundle.animator is None:
            raise ValueError("an animator checkpoint is required")
        self.bundle = bundle
        self.cfg = bundle.cfg
        self.spec = bundle.spec
        self.renderer = bundle.renderer.eval()
        self.animator = bundle.animator.eval()
        self.normalizer = bundle.normalizer
        self.logmel = LogMel(self.cfg.audio).to(self.device)
        self.gpu_lock = threading.Lock()
        self.watermark = Watermarker(watermark_key) if watermark_key is not None else None
        self._personal: OrderedDict[str, torch.nn.Module] = OrderedDict()
        self._max_personal = max_personal_renderers

    # ---- precision -------------------------------------------------------------------------------------------------
    def autocast(self):
        if self.device.type == "cuda":
            dt = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
            return torch.autocast("cuda", dtype=dt)
        return contextlib.nullcontext()

    # ---- identities ------------------------------------------------------------------------------------------------
    def create_identity(self, image, video_frames=None, detector=None, identity_id: str | None = None, already_cropped: bool = False) -> Identity:
        with self.gpu_lock, torch.no_grad(), self.autocast():
            ident = build_identity(self.renderer, self.spec, image, video_frames, detector, identity_id, already_cropped=already_cropped)
        ident.source = ident.source.to(dtype=torch.float32)
        ident.src_motion = ident.src_motion.float()
        if ident.style_ref is not None:
            ident.style_ref = ident.style_ref.float()
        return ident

    def load_identity(self, path: str | Path) -> Identity:
        return Identity.load(path, self.device)

    def renderer_for(self, identity: Identity) -> torch.nn.Module:
        if not identity.renderer_state:
            return self.renderer
        r = self._personal.get(identity.id)
        if r is None:
            r = copy.deepcopy(self.renderer)
            r.load_state_dict(identity.renderer_state, strict=False)
            r.eval()
            self._personal[identity.id] = r
            while len(self._personal) > self._max_personal:
                self._personal.popitem(last=False)
        self._personal.move_to_end(identity.id)
        return r

    # ---- per-chunk work --------------------------------------------------------------------------------------------
    @torch.no_grad()
    def audio_features(self, segment: np.ndarray) -> torch.Tensor:
        """Raw samples covering the mel context of frames [f0 - left, f1 + right) -> (1, f1 - f0, audio_dim)."""
        x = torch.from_numpy(segment).to(self.device)[None]
        mel = self.logmel(x, padded=True)
        return self.animator.encode_audio(mel)

    @torch.no_grad()
    def render(self, identity: Identity, motion_raw: torch.Tensor) -> np.ndarray:
        """(n, Dm) raw motion -> (n, H, W, 3) uint8."""
        r = self.renderer_for(identity)
        with self.autocast():
            img = r.render(identity.source, self.spec.unpack(motion_raw.float()))
        return (img.float().clamp(0, 1) * 255).round().to(torch.uint8).permute(0, 2, 3, 1).cpu().numpy()

    def new_session(self, identity: Identity, **options):
        from .session import SessionOptions, StreamingSession

        return StreamingSession(self, identity, SessionOptions(**options))

    def render_offline(self, identity: Identity, audio: np.ndarray, tail_frames: int = 10, return_motion: bool = False, **options):
        """Whole utterance -> (frames (T, H, W, 3) uint8, audio (T * spf,) float32[, motion (T, Dm)]), through the same
        streaming path.

        Frame k shows audio[k * spf : (k + 1) * spf]. (A live session starts speech a few safety frames after the
        playhead; those leading idle frames are dropped here so the output lines up with the input.)"""
        sess = self.new_session(identity, **options)
        lead = sess.opts.safety_frames
        sess.push_audio(audio.astype(np.float32))
        n = lead + -(-len(audio) // self.cfg.audio.samples_per_frame) + tail_frames
        frames, pcm, motion = [], [], []
        for i in range(n):
            f = sess.read_frame_sync()
            if i >= lead:
                frames.append(f.rgb)
                pcm.append(f.audio)
                motion.append(f.motion)
        sess.close()
        if return_motion:
            return np.stack(frames), np.concatenate(pcm), np.stack(motion)
        return np.stack(frames), np.concatenate(pcm)
