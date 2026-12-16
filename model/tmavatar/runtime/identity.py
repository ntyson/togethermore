"""Identities: everything about one person that sessions reuse. Built in well under a second from a photo (zero-shot),
optionally enriched with the capture video (speaking style) and a personalised renderer (fine-tuned in background)."""

from __future__ import annotations

import io
import uuid
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import torch
from PIL import Image, ImageOps

from ..data.preprocess import CenterDetector, apply_crop, crop_box
from ..render.encoders import Motion
from ..render.renderer import Source


def load_image(data: bytes | str | Path | np.ndarray | Image.Image) -> np.ndarray:
    if isinstance(data, np.ndarray):
        return data[..., :3].astype(np.uint8)
    if isinstance(data, (bytes, bytearray)):
        img = Image.open(io.BytesIO(data))
    elif isinstance(data, Image.Image):
        img = data
    else:
        img = Image.open(data)
    img = ImageOps.exif_transpose(img).convert("RGB")
    return np.asarray(img)


def crop_portrait(rgb: np.ndarray, size: int, detector=None, scale: float = 2.2) -> tuple[np.ndarray, np.ndarray]:
    """Square head-and-shoulders crop around the largest face. Returns (crop uint8 (size, size, 3), crop (cx, cy, s))."""
    det = detector or CenterDetector()
    faces = det.detect(rgb)
    if not faces:
        faces = CenterDetector().detect(rgb)
    face = max(faces, key=lambda f: f.box[2] - f.box[0])
    crop = crop_box(face.box, scale)
    return apply_crop(rgb, crop, size), crop


@dataclass
class Identity:
    id: str
    source: Source
    src_motion: torch.Tensor  # (Dm,) raw packed motion of the photo
    portrait: np.ndarray  # (S, S, 3) uint8 crop that the renderer animates
    style_ref: torch.Tensor | None = None  # (T, Dm) raw motion from the capture video
    renderer_state: dict | None = None  # personalised renderer weights, if any
    meta: dict = field(default_factory=dict)

    def save(self, path: str | Path) -> None:
        s = self.source
        blob = {
            "id": self.id,
            "feat": s.feat.half().cpu(),
            "motion": {k: (None if v is None else v.float().cpu()) for k, v in vars(s.motion).items()},
            "kp": s.kp.float().cpu(),
            "src_motion": self.src_motion.float().cpu(),
            "portrait": torch.from_numpy(self.portrait.copy()),
            "style_ref": None if self.style_ref is None else self.style_ref.float().cpu(),
            "renderer_state": self.renderer_state,
            "meta": self.meta,
        }
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        torch.save(blob, path)

    @staticmethod
    def load(path: str | Path, device=None, dtype=torch.float32) -> "Identity":
        b = torch.load(path, map_location="cpu", weights_only=False)
        m = Motion(**{k: (None if v is None else v.to(device, dtype)) for k, v in b["motion"].items()})
        src = Source(b["feat"].to(device, dtype), m, b["kp"].to(device, dtype))
        return Identity(
            id=b["id"],
            source=src,
            src_motion=b["src_motion"].to(device, dtype),
            portrait=b["portrait"].numpy(),
            style_ref=None if b["style_ref"] is None else b["style_ref"].to(device, dtype),
            renderer_state=b["renderer_state"],
            meta=b["meta"],
        )


def to_tensor(img: np.ndarray, device, dtype) -> torch.Tensor:
    return torch.from_numpy(img.copy()).permute(2, 0, 1)[None].to(device=device, dtype=dtype) / 255.0


@torch.no_grad()
def build_identity(renderer, spec, image, video_frames=None, detector=None, identity_id: str | None = None, max_style_frames: int = 750, already_cropped: bool = False) -> Identity:
    """Zero-shot identity from one photo; if ``video_frames`` (the capture recording) is given, its motion becomes the
    style reference so the avatar moves like this person, with no training."""
    p = next(renderer.parameters())
    rgb = load_image(image)
    if already_cropped:  # the caller framed it (e.g. the app's capture screen); just resize
        s = renderer.cfg.output_size
        crop = np.asarray(Image.fromarray(rgb).resize((s, s), Image.LANCZOS)) if rgb.shape[:2] != (s, s) else rgb
        box = np.array([rgb.shape[1] / 2, rgb.shape[0] / 2, min(rgb.shape[:2])])
    else:
        crop, box = crop_portrait(rgb, renderer.cfg.output_size, detector)
    x = to_tensor(crop, p.device, p.dtype)
    src = renderer.encode_source(x)
    src_motion = spec.pack(src.motion)[0]
    style = None
    if video_frames is not None and len(video_frames) > 0:
        frames = video_frames[:max_style_frames]
        _, vbox = crop_portrait(frames[len(frames) // 2], renderer.cfg.input_size, detector)  # one fixed crop, like training
        motions = []
        for i in range(0, len(frames), 32):
            batch = torch.cat([to_tensor(apply_crop(f, vbox, renderer.cfg.input_size), p.device, p.dtype) for f in frames[i : i + 32]])
            motions.append(spec.pack(renderer.extract_motion(batch)))
        style = torch.cat(motions)
    return Identity(
        id=identity_id or uuid.uuid4().hex,
        source=src,
        src_motion=src_motion,
        portrait=crop,
        style_ref=style,
        meta={"crop": box.tolist(), "image_size": list(rgb.shape[:2])},
    )
