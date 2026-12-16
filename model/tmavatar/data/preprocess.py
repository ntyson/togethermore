"""Raw talking-head videos -> training clips (see tmavatar.data.datasets for the layout).

    python -m tmavatar.data.preprocess --videos /raw/hdtf/*.mp4 --out /datasets/hdtf_clips --crop-size 512 \
        --landmarker face_landmarker.task --workers 16

Per video: decode at 25 fps, extract 16 kHz mono audio, detect the face on every frame (MediaPipe Face Landmarker),
split into segments wherever the face is lost, jumps (scene cut) or drifts out of its crop, and write each segment as
a clip with one fixed square crop (2.2x the face, shifted up to include hair and shoulders). Clips that are too short,
too small or too blurry are dropped. Per-frame mouth/eye boxes and head pose are saved for the regional and pose
losses. Lip-sync filtering happens later with the sync expert (``tmavatar.eval.sync_filter``).
"""

from __future__ import annotations

import argparse
import glob
import json
import shutil
import subprocess
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image

LIPS = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 185, 40, 39, 37, 0, 267, 269, 270, 409, 13, 14]
EYES = [33, 133, 160, 159, 158, 144, 145, 153, 362, 263, 387, 386, 385, 373, 374, 380]


@dataclass
class Face:
    box: np.ndarray  # (4,) x0, y0, x1, y1 pixels
    score: float
    landmarks: np.ndarray | None = None  # (N, 2) pixels
    pose: np.ndarray | None = None  # (3,) pitch, yaw, roll degrees


class CenterDetector:
    """Fallback for framed selfies (the app's capture screen has a face guide): assumes a centred face."""

    def __init__(self, face_frac: float = 0.42, center_y: float = 0.45):
        self.face_frac, self.center_y = face_frac, center_y

    def detect(self, rgb: np.ndarray) -> list[Face]:
        h, w = rgb.shape[:2]
        s = self.face_frac * min(h, w)
        cx, cy = w / 2, h * self.center_y
        return [Face(np.array([cx - s / 2, cy - s / 2, cx + s / 2, cy + s / 2]), 1.0)]


class MediaPipeDetector:
    """MediaPipe Face Landmarker (Apache-2.0): 478 landmarks + a facial transformation matrix for head pose."""

    def __init__(self, model_path: str):
        import mediapipe as mp
        from mediapipe.tasks import python as mpt
        from mediapipe.tasks.python import vision

        opts = vision.FaceLandmarkerOptions(
            base_options=mpt.BaseOptions(model_asset_path=model_path),
            num_faces=2,
            output_facial_transformation_matrixes=True,
            running_mode=vision.RunningMode.IMAGE,
        )
        self.mp = mp
        self.lm = vision.FaceLandmarker.create_from_options(opts)

    def detect(self, rgb: np.ndarray) -> list[Face]:
        h, w = rgb.shape[:2]
        res = self.lm.detect(self.mp.Image(image_format=self.mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb)))
        faces = []
        for i, lms in enumerate(res.face_landmarks):
            pts = np.array([[p.x * w, p.y * h] for p in lms], dtype=np.float32)
            x0, y0 = pts.min(0)
            x1, y1 = pts.max(0)
            pose = None
            if res.facial_transformation_matrixes:
                pose = rotation_to_euler(np.asarray(res.facial_transformation_matrixes[i])[:3, :3]) * np.array([1.0, -1.0, -1.0])
            faces.append(Face(np.array([x0, y0, x1, y1]), 1.0, pts, pose))
        return faces


def rotation_to_euler(r: np.ndarray) -> np.ndarray:
    """Inverse of geometry.euler_to_rotation (R = Rz Ry Rx) -> (pitch, yaw, roll) degrees."""
    yaw = np.arcsin(np.clip(-r[2, 0], -1, 1))
    pitch = np.arctan2(r[2, 1], r[2, 2])
    roll = np.arctan2(r[1, 0], r[0, 0])
    return np.degrees([pitch, yaw, roll])


def probe(path: str) -> tuple[int, int]:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", path],
        capture_output=True, text=True, check=True,
    )
    s = json.loads(out.stdout)["streams"][0]
    return int(s["width"]), int(s["height"])


def decode_frames(path: str, fps: int = 25, max_side: int = 1280):
    w, h = probe(path)
    scale = min(1.0, max_side / max(w, h))
    w2, h2 = int(w * scale) // 2 * 2, int(h * scale) // 2 * 2
    cmd = ["ffmpeg", "-v", "error", "-i", path, "-vf", f"fps={fps},scale={w2}:{h2}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    n = w2 * h2 * 3
    try:
        while True:
            buf = proc.stdout.read(n)
            if len(buf) < n:
                break
            yield np.frombuffer(buf, dtype=np.uint8).reshape(h2, w2, 3)
    finally:
        proc.stdout.close()
        proc.wait()


def extract_audio(path: str, out_wav: Path, start_s: float = 0.0, dur_s: float | None = None) -> bool:
    cmd = ["ffmpeg", "-v", "error", "-y", "-ss", f"{start_s:.3f}", "-i", path]
    if dur_s is not None:
        cmd += ["-t", f"{dur_s:.3f}"]
    cmd += ["-vn", "-ac", "1", "-ar", "16000", "-acodec", "pcm_s16le", str(out_wav)]
    return subprocess.run(cmd, capture_output=True).returncode == 0 and out_wav.exists()


def crop_box(face_box: np.ndarray, scale: float = 2.2, shift_up: float = 0.1) -> np.ndarray:
    """Square crop (cx, cy, size) around a face box: ``scale`` times the face size, nudged up."""
    x0, y0, x1, y1 = face_box
    size = max(x1 - x0, y1 - y0) * scale
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2 - shift_up * (y1 - y0)
    return np.array([cx, cy, size])


def apply_crop(rgb: np.ndarray, crop: np.ndarray, out_size: int) -> np.ndarray:
    cx, cy, size = crop
    h, w = rgb.shape[:2]
    x0, y0 = int(round(cx - size / 2)), int(round(cy - size / 2))
    s = int(round(size))
    pad = max(0, -x0, -y0, x0 + s - w, y0 + s - h)
    if pad:
        rgb = np.pad(rgb, ((pad, pad), (pad, pad), (0, 0)), mode="edge")
        x0, y0 = x0 + pad, y0 + pad
    return np.asarray(Image.fromarray(rgb[y0 : y0 + s, x0 : x0 + s]).resize((out_size, out_size), Image.LANCZOS))


def to_crop_coords(pts: np.ndarray, crop: np.ndarray) -> np.ndarray:
    cx, cy, size = crop
    return (pts - np.array([cx - size / 2, cy - size / 2])) / size


def region_box(pts: np.ndarray, idx: list[int], crop: np.ndarray, pad: float = 0.35) -> list[float]:
    """Square box (normalised to the crop) around a landmark group, padded by ``pad`` of its size on each side."""
    p = to_crop_coords(pts[idx], crop)
    c = (p.min(0) + p.max(0)) / 2
    half = (p.max(0) - p.min(0)).max() * (0.5 + pad)
    return [float(np.clip(v, 0, 1)) for v in (c[0] - half, c[1] - half, c[0] + half, c[1] + half)]


def sharpness(rgb: np.ndarray) -> float:
    g = rgb.mean(-1)
    lap = g[1:-1, 1:-1] * 4 - g[:-2, 1:-1] - g[2:, 1:-1] - g[1:-1, :-2] - g[1:-1, 2:]
    return float(lap.var())


def segment_track(faces: list[Face | None], max_jump: float = 0.25) -> list[tuple[int, int]]:
    """Split into runs of frames with a face whose centre does not jump by more than max_jump of its size."""
    segs, start, prev = [], None, None
    for i, f in enumerate(faces + [None]):
        ok = f is not None
        if ok and prev is not None:
            c0 = (prev.box[:2] + prev.box[2:]) / 2
            c1 = (f.box[:2] + f.box[2:]) / 2
            ok = np.linalg.norm(c1 - c0) < max_jump * (prev.box[2] - prev.box[0])
        if not ok:
            if start is not None:
                segs.append((start, i))
            start = i if f is not None else None
        elif start is None:
            start = i
        prev = f
    return segs


def split_by_drift(faces: list[Face], lo: int, hi: int, scale: float, max_drift: float) -> list[tuple[int, int, np.ndarray]]:
    """Fixed crops: grow a run while every face stays within max_drift of the run's median crop."""
    out, s = [], lo
    while s < hi:
        e = s + 1
        while e < hi:
            boxes = np.stack([faces[i].box for i in range(s, e + 1)])
            c = crop_box(np.median(boxes, 0), scale)
            centers = (boxes[:, :2] + boxes[:, 2:]) / 2
            sizes = boxes[:, 2] - boxes[:, 0]
            if np.abs(centers - np.median(centers, 0)).max() > max_drift * c[2] or (sizes.max() / sizes.min()) > 1.3:
                break
            e += 1
        boxes = np.stack([faces[i].box for i in range(s, e)])
        out.append((s, e, crop_box(np.median(boxes, 0), scale)))
        s = e
    return out


def process_video(path: str, out_root: str, detector_spec: str, crop_size: int = 512, fps: int = 25, min_seconds: float = 2.0,
                  max_seconds: float = 20.0, scale: float = 2.2, min_face: int = 128, max_drift: float = 0.08, min_sharpness: float = 20.0) -> list[dict]:
    """Two decode passes so memory stays flat for hour-long videos: detect faces, plan clips, then crop and write."""
    detector = make_detector(detector_spec)
    faces: list[Face | None] = []
    for rgb in decode_frames(path, fps):
        found = [f for f in detector.detect(rgb) if (f.box[2] - f.box[0]) >= min_face * 0.45]
        faces.append(max(found, key=lambda f: f.box[2] - f.box[0]) if found else None)

    plan = []  # (start, end, crop)
    for lo, hi in segment_track(faces):
        for s, e, crop in split_by_drift(faces, lo, hi, scale, max_drift):
            for cs in range(s, e, int(max_seconds * fps)):
                ce = min(e, cs + int(max_seconds * fps))
                if ce - cs >= min_seconds * fps and crop[2] >= min_face:
                    plan.append((cs, ce, crop))
    if not plan:
        return []

    stem = Path(path).stem
    out_root = Path(out_root)
    starts = {cs: (cs, ce, crop) for cs, ce, crop in plan}
    active: dict[int, tuple] = {}
    sharp: dict[int, list[float]] = {}
    for i, rgb in enumerate(decode_frames(path, fps)):
        if i in starts:
            active[i] = starts[i]
            sharp[i] = []
            (out_root / f"{stem}_{i:06d}" / "frames").mkdir(parents=True, exist_ok=True)
        for cs, (_, ce, crop) in list(active.items()):
            if i >= ce:
                del active[cs]
                continue
            c = apply_crop(rgb, crop, crop_size)
            Image.fromarray(c).save(out_root / f"{stem}_{cs:06d}" / "frames" / f"{i - cs:06d}.jpg", quality=95)
            if (i - cs) % 10 == 0:
                sharp[cs].append(sharpness(c))

    clips = []
    for cs, ce, crop in plan:
        d = out_root / f"{stem}_{cs:06d}"
        n_written = len(list((d / "frames").glob("*.jpg")))
        if n_written < ce - cs or np.median(sharp[cs]) < min_sharpness or not extract_audio(path, d / "audio.wav", cs / fps, (ce - cs) / fps):
            shutil.rmtree(d, ignore_errors=True)
            continue
        fs = faces[cs:ce]
        meta = {"fps": fps, "num_frames": ce - cs, "identity": stem, "source": path, "size": crop_size, "crop": crop.round(2).tolist()}
        if all(f.landmarks is not None for f in fs):
            meta["mouth_box"] = [region_box(f.landmarks, LIPS, crop) for f in fs]
            meta["eye_box"] = [region_box(f.landmarks, EYES, crop, pad=0.25) for f in fs]
        if all(f.pose is not None for f in fs):
            meta["pose"] = [np.round(f.pose, 3).tolist() for f in fs]
        (d / "meta.json").write_text(json.dumps(meta))
        clips.append({"clip": d.name, "num_frames": ce - cs, "identity": stem})
    return clips


def make_detector(spec: str):
    if spec == "center":
        return CenterDetector()
    return MediaPipeDetector(spec)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--videos", nargs="+", required=True, help="files or globs")
    ap.add_argument("--out", required=True)
    ap.add_argument("--landmarker", default="center", help="path to face_landmarker.task, or 'center' for framed selfies")
    ap.add_argument("--crop-size", type=int, default=512)
    ap.add_argument("--min-face", type=int, default=128)
    ap.add_argument("--workers", type=int, default=4)
    args = ap.parse_args(argv)
    paths = sorted({p for g in args.videos for p in glob.glob(g, recursive=True)})
    Path(args.out).mkdir(parents=True, exist_ok=True)
    index = []
    with ProcessPoolExecutor(args.workers) as ex:
        futs = [ex.submit(process_video, p, args.out, args.landmarker, args.crop_size, min_face=args.min_face) for p in paths]
        for p, f in zip(paths, futs):
            try:
                got = f.result()
                index += got
                print(f"{p}: {len(got)} clips")
            except Exception as err:  # keep going: one broken file should not stop a 100k-video job
                print(f"{p}: FAILED {err}")
    idx_path = Path(args.out) / "index.json"
    if idx_path.exists():
        index = json.loads(idx_path.read_text()) + index
    idx_path.write_text(json.dumps(index))
    print(f"{len(index)} clips in {idx_path}")


if __name__ == "__main__":
    main()
