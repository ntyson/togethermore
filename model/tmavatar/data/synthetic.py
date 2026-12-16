"""Procedural talking faces with matching synthetic speech.

Not a substitute for real data: it exists so the entire pipeline (preprocessed-clip format, all three training stages,
the streaming runtime) can be trained and checked end to end on a laptop CPU, with ground truth to measure lip sync
against. Each clip has a random identity (skin, hair, head shape, colours), formant-synthesised "speech" with pauses
and consonant closures, mouth shapes that follow the vowels and lead the sound by 40 ms (coarticulation),
speech-coupled head motion, and blinks.
"""

from __future__ import annotations

import json
import math
import wave
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np
from PIL import Image

SR = 16000
FPS = 25

# formants (Hz), mouth opening, lip rounding
VOWELS = {
    "a": ((800, 1200, 2500), 1.0, 0.0),
    "e": ((500, 1800, 2500), 0.55, 0.0),
    "i": ((300, 2300, 3000), 0.3, 0.0),
    "o": ((500, 900, 2400), 0.7, 0.8),
    "u": ((320, 800, 2300), 0.35, 1.0),
}
INNER_MOUTH = np.array([90, 10, 30], dtype=np.float32)


@dataclass
class Identity:
    bg_top: tuple
    bg_bottom: tuple
    skin: tuple
    hair: tuple
    shirt: tuple
    lips: tuple
    cx: float
    cy: float
    head_rx: float
    head_ry: float
    eye_dx: float
    eye_y: float
    mouth_y: float
    mouth_w: float
    glasses: bool
    f0: float


def _color(rng, lo, hi, avoid=INNER_MOUTH, min_dist=80.0):
    while True:
        c = rng.uniform(lo, hi, size=3)
        if np.linalg.norm(c - avoid) > min_dist:
            return tuple(float(x) for x in c)


def random_identity(rng: np.random.Generator) -> Identity:
    skin_base = np.array([[255, 224, 196], [234, 192, 150], [198, 144, 102], [141, 98, 66], [92, 62, 44]], dtype=float)
    skin = skin_base[rng.integers(len(skin_base))] * rng.uniform(0.92, 1.05)
    hair_base = np.array([[25, 22, 20], [80, 50, 30], [150, 110, 60], [210, 180, 120], [170, 170, 170], [120, 40, 20]], dtype=float)
    hair = hair_base[rng.integers(len(hair_base))] * rng.uniform(0.85, 1.1)
    return Identity(
        bg_top=_color(rng, 120, 250),
        bg_bottom=_color(rng, 60, 220),
        skin=tuple(float(x) for x in np.clip(skin, 0, 255)),
        hair=tuple(float(x) for x in np.clip(hair, 0, 255)),
        shirt=_color(rng, 30, 230),
        lips=tuple(float(x) for x in np.clip(np.array(skin) * np.array([0.85, 0.55, 0.6]) + [30, 0, 10], 0, 255)),
        cx=float(rng.uniform(-0.06, 0.06)),
        cy=float(rng.uniform(-0.1, 0.0)),
        head_rx=float(rng.uniform(0.46, 0.56)),
        head_ry=float(rng.uniform(0.58, 0.68)),
        eye_dx=float(rng.uniform(0.33, 0.43)),
        eye_y=float(rng.uniform(-0.22, -0.1)),
        mouth_y=float(rng.uniform(0.42, 0.52)),
        mouth_w=float(rng.uniform(0.26, 0.36)),
        glasses=bool(rng.random() < 0.2),
        f0=float(rng.uniform(95, 220)),
    )


def _smooth(x: np.ndarray, sigma: float) -> np.ndarray:
    r = max(1, int(3 * sigma))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    return np.convolve(np.pad(x, r, mode="edge"), k, mode="valid")


def _smooth_noise(rng, n, scale, sigma):
    x = _smooth(rng.standard_normal(n + 1), sigma)[:n]
    return scale * x / (x.std() + 1e-8)


def synth_speech(rng: np.random.Generator, seconds: float, f0: float = 150.0, lead: float = 0.04):
    """Returns audio (N,) float32 in [-1, 1], mouth opening (T,) and lip rounding (T,) per video frame."""
    n, t_frames = int(seconds * SR), int(round(seconds * FPS))
    audio = np.zeros(n, dtype=np.float64)
    # Mouth targets are sampled on a fine grid (1 ms) and then read at frame times shifted by `lead`.
    fine = int(seconds * 1000) + 200
    open_ms = np.zeros(fine)
    round_ms = np.zeros(fine)
    t = rng.uniform(0.15, 0.6)
    while t < seconds - 0.35:
        if rng.random() < 0.18:  # pause
            t += rng.uniform(0.25, 0.9)
            continue
        vowel = rng.choice(list(VOWELS))
        (formants, op, rd) = VOWELS[vowel]
        onset = rng.choice(["none", "fric", "stop", "nasal"], p=[0.3, 0.25, 0.25, 0.2])
        on_dur = {"none": 0.0, "fric": 0.06, "stop": 0.06, "nasal": 0.07}[onset]
        v_dur = rng.uniform(0.11, 0.26)
        s0 = int(t * SR)
        # consonant onset
        if onset == "fric":
            k = int(on_dur * SR)
            noise = np.diff(rng.standard_normal(k + 1)) * 0.15
            audio[s0 : s0 + k] += noise * np.hanning(k)
            open_ms[int(t * 1000) : int((t + on_dur) * 1000)] = 0.18
        elif onset == "stop":  # closure (silent, lips shut) then a short burst
            k = int(0.012 * SR)
            b0 = s0 + int(0.045 * SR)
            audio[b0 : b0 + k] += rng.standard_normal(k) * 0.2 * np.hanning(k)
            open_ms[int(t * 1000) : int((t + 0.05) * 1000)] = 0.0
        elif onset == "nasal":  # lips shut, low hum
            k = int(on_dur * SR)
            tt = np.arange(k) / SR
            audio[s0 : s0 + k] += 0.12 * np.sin(2 * np.pi * f0 * tt) * np.hanning(k)
            open_ms[int(t * 1000) : int((t + on_dur) * 1000)] = 0.0
        # vowel
        v0 = s0 + int(on_dur * SR)
        k = int(v_dur * SR)
        tt = np.arange(k) / SR
        env = np.minimum(1, tt / 0.025) * np.minimum(1, (v_dur - tt) / 0.045)
        env = np.clip(env, 0, 1) * rng.uniform(0.6, 1.0)
        pitch = f0 * (1 + 0.06 * np.sin(2 * np.pi * rng.uniform(1, 3) * tt + rng.uniform(0, 6)))
        phase = 2 * np.pi * np.cumsum(pitch) / SR
        sig = np.zeros(k)
        for h in range(1, int(4500 / f0)):
            fh = h * f0
            amp = sum(math.exp(-0.5 * ((fh - fm) / (60 + 0.08 * fm)) ** 2) for fm in formants) + 0.02
            sig += amp / math.sqrt(h) * np.sin(h * phase)
        audio[v0 : v0 + k] += 0.25 * env * sig / (np.abs(sig).max() + 1e-8)
        m0, m1 = int((t + on_dur) * 1000), int((t + on_dur + v_dur) * 1000)
        env_ms = np.interp(np.arange(m1 - m0) / 1000, tt, env)
        open_ms[m0:m1] = np.maximum(open_ms[m0:m1], op * env_ms)
        round_ms[m0:m1] = rd
        t += on_dur + v_dur + rng.uniform(0.0, 0.06)
    audio += rng.standard_normal(n) * 1e-3
    audio = (audio / (np.abs(audio).max() + 1e-8) * rng.uniform(0.3, 0.7)).astype(np.float32)
    open_ms = _smooth(open_ms, 15)
    round_ms = _smooth(round_ms, 25)
    frame_ms = ((np.arange(t_frames) + 0.5) / FPS + lead) * 1000
    idx = np.clip(frame_ms.astype(int), 0, fine - 1)
    return audio, open_ms[idx].astype(np.float32), round_ms[idx].astype(np.float32)


def synth_motion(rng: np.random.Generator, mouth_open: np.ndarray):
    """Head pose (T, 3) degrees (pitch, yaw, roll) and eyelid openness (T,)."""
    t = len(mouth_open)
    talk = _smooth(mouth_open, 6)
    pitch = _smooth_noise(rng, t, 4.0, 20) + 6.0 * (talk - talk.mean())
    yaw = _smooth_noise(rng, t, 9.0, 30)
    roll = _smooth_noise(rng, t, 3.0, 35)
    lid = np.ones(t)
    f = int(rng.integers(10, 60))
    while f < t:
        for j, v in enumerate((0.4, 0.05, 0.05, 0.5)):
            if f + j < t:
                lid[f + j] = v
        f += int(rng.integers(50, 130))
    return np.stack([pitch, yaw, roll], 1).astype(np.float32), lid.astype(np.float32)


def render_frame(ident: Identity, pose_deg, mouth_open: float, mouth_round: float, eyelid: float, size: int = 64, ss: int = 2):
    """Draw one frame. Returns (uint8 image (size, size, 3), mouth box, eye box), boxes normalised (x0, y0, x1, y1)."""
    s = size * ss
    v, u = np.mgrid[0:s, 0:s]
    u = (u + 0.5) / s * 2 - 1
    v = (v + 0.5) / s * 2 - 1
    top, bot = np.array(ident.bg_top), np.array(ident.bg_bottom)
    w = ((v + 1) / 2)[..., None]
    img = top * (1 - w) + bot * w
    pitch, yaw, roll = np.radians(pose_deg)

    def ell(cx, cy, rx, ry, rot=0.0):
        du, dv = u - cx, v - cy
        c, sn = math.cos(rot), math.sin(rot)
        lu, lv = c * du + sn * dv, -sn * du + c * dv
        return (lu / rx) ** 2 + (lv / ry) ** 2 <= 1.0

    def paint(mask, color):
        img[mask] = color

    hx = ident.cx + 0.18 * math.sin(yaw)
    hy = ident.cy + 0.10 * math.sin(pitch)
    rx = ident.head_rx * (1 - 0.08 * abs(math.sin(yaw)))
    ry = ident.head_ry
    paint(ell(ident.cx, 1.22, 0.95, 0.42), ident.shirt)  # shoulders
    paint(ell(ident.cx + 0.05 * math.sin(yaw), hy + ry * 0.95, rx * 0.42, ry * 0.45), np.array(ident.skin) * 0.9)  # neck
    paint(ell(hx, hy - ry * 0.12, rx * 1.12, ry * 0.98, roll), ident.hair)  # hair behind
    paint(ell(hx, hy, rx, ry, roll), ident.skin)  # head

    def local(px, py):  # face-local (fractions of rx, ry) -> image coords, rotated by roll around the head centre
        x, y = px * rx, py * ry
        c, sn = math.cos(roll), math.sin(roll)
        return hx + c * x - sn * y, hy + sn * x + c * y

    fringe = ell(hx, hy - ry * 0.12, rx * 1.12, ry * 0.98, roll) & ~ell(*local(0, 0.12), rx * 1.02, ry * 0.86, roll)
    paint(fringe & (v < hy), ident.hair)
    fx = 0.55 * math.sin(yaw)  # features shift more than the outline: cheap parallax
    fy = 0.35 * math.sin(pitch)
    eye_boxes = []
    for side in (-1, 1):
        ex, ey = local(side * ident.eye_dx * math.cos(yaw) + fx, ident.eye_y + fy)
        erx = 0.13 * rx * (1 - 0.3 * abs(math.sin(yaw)))
        ery = max(0.012, 0.075 * ry * eyelid)
        paint(ell(*local(side * ident.eye_dx * math.cos(yaw) + fx, ident.eye_y + fy - 0.13), erx * 1.2, 0.02, roll), np.array(ident.hair) * 0.8)
        paint(ell(ex, ey, erx, ery, roll), (245, 245, 245))
        if eyelid > 0.3:
            paint(ell(ex + 0.02 * math.sin(yaw), ey, 0.045 * rx * 1.6, min(ery, 0.045 * rx * 1.6), roll), (35, 30, 45))
        if ident.glasses:
            ring = ell(ex, ey, erx * 1.9, 0.11 * ry, roll) & ~ell(ex, ey, erx * 1.65, 0.09 * ry, roll)
            paint(ring, (40, 40, 40))
        eye_boxes.append((ex, ey, erx, 0.075 * ry))
    paint(ell(*local(fx * 1.1, 0.12 + fy), 0.07 * rx, 0.1 * ry, roll), np.array(ident.skin) * 0.82)  # nose
    mx, my = local(fx, ident.mouth_y + fy * 0.8)
    mrx = ident.mouth_w * rx * (1 - 0.42 * mouth_round) * (1 - 0.25 * abs(math.sin(yaw)))
    mry = (0.035 + 0.16 * mouth_open) * ry
    paint(ell(mx, my, mrx, mry, roll), ident.lips)
    if mouth_open > 0.04:
        inner = ell(mx, my, mrx * 0.82, mry * 0.72, roll)
        paint(inner, INNER_MOUTH)
        if mouth_open > 0.25:
            paint(inner & ell(mx, my - mry * 0.55, mrx * 0.7, mry * 0.3, roll), (235, 235, 225))  # teeth
    else:
        paint(ell(mx, my, mrx * 0.9, 0.006, roll), np.array(ident.lips) * 0.6)
    img = img.reshape(size, ss, size, ss, 3).mean((1, 3))
    to01 = lambda a: (a + 1) / 2  # noqa: E731
    pad = 1.6
    mouth_box = (to01(mx - mrx * pad), to01(my - (0.2 * ry) * pad), to01(mx + mrx * pad), to01(my + (0.2 * ry) * pad))
    exs = [b[0] for b in eye_boxes]
    eye_box = (to01(min(exs) - 0.12), to01(eye_boxes[0][1] - 0.1), to01(max(exs) + 0.12), to01(eye_boxes[0][1] + 0.1))
    clip = lambda b: tuple(float(np.clip(x, 0, 1)) for x in b)  # noqa: E731
    return np.clip(img, 0, 255).astype(np.uint8), clip(mouth_box), clip(eye_box)


def measure_mouth_open(frames: np.ndarray, tol: float = 45.0) -> np.ndarray:
    """Fraction of pixels showing the inner mouth colour, per frame: a pixel-level readout of how open the mouth is."""
    d = np.linalg.norm(frames.astype(np.float32) - INNER_MOUTH, axis=-1)
    return (d < tol).reshape(len(frames), -1).mean(1)


def write_wav(path: Path, audio: np.ndarray, sr: int = SR) -> None:
    pcm = (np.clip(audio, -1, 1) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def make_clip(rng, ident: Identity, seconds: float, size: int):
    audio, mo, mr = synth_speech(rng, seconds, f0=ident.f0)
    pose, lid = synth_motion(rng, mo)
    frames, mboxes, eboxes = [], [], []
    for i in range(len(mo)):
        img, mb, eb = render_frame(ident, pose[i], float(mo[i]), float(mr[i]), float(lid[i]), size)
        frames.append(img)
        mboxes.append(mb)
        eboxes.append(eb)
    return dict(audio=audio, frames=np.stack(frames), mouth_open=mo, mouth_round=mr, pose=pose, eyelid=lid, mouth_box=mboxes, eye_box=eboxes)


def _write_clip(root: Path, clip_id: str, identity_name: str, ident: Identity, c: dict, size: int) -> dict:
    d = root / clip_id
    (d / "frames").mkdir(parents=True, exist_ok=True)
    for k, fr in enumerate(c["frames"]):
        Image.fromarray(fr).save(d / "frames" / f"{k:06d}.jpg", quality=95)
    write_wav(d / "audio.wav", c["audio"])
    meta = {
        "fps": FPS,
        "num_frames": len(c["frames"]),
        "identity": identity_name,
        "source": "synthetic",
        "size": size,
        "pose": c["pose"].round(3).tolist(),
        "mouth_box": [list(map(lambda x: round(x, 4), b)) for b in c["mouth_box"]],
        "eye_box": [list(map(lambda x: round(x, 4), b)) for b in c["eye_box"]],
        "synthetic": {"mouth_open": c["mouth_open"].round(4).tolist(), "identity": asdict(ident)},
    }
    (d / "meta.json").write_text(json.dumps(meta))
    return {"clip": clip_id, "num_frames": meta["num_frames"], "identity": identity_name}


def write_dataset(root: str | Path, identities: int = 40, clips_per_identity: int = 2, seconds: float = 10.0, size: int = 64, seed: int = 0) -> list[dict]:
    """Write clips in the standard preprocessed layout (frames/*.jpg, audio.wav, meta.json) plus index.json."""
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(seed)
    index = []
    for i in range(identities):
        ident = random_identity(rng)
        for j in range(clips_per_identity):
            index.append(_write_clip(root, f"synth{i:04d}_{j}", f"synth{i:04d}", ident, make_clip(rng, ident, seconds, size), size))
    (root / "index.json").write_text(json.dumps(index, indent=0))
    return index


def write_new_speech(src_root: str | Path, root: str | Path, identities: int = 6, seconds: float = 8.0, seed: int = 4242) -> list[dict]:
    """New clips (new speech, new motion) for identities that already exist in ``src_root``: tests the audio -> motion
    model on unheard audio while the renderer sees faces it was trained on."""
    src_root, root = Path(src_root), Path(root)
    root.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(seed)
    seen, index = set(), []
    for meta_path in sorted(src_root.glob("*/meta.json")):
        m = json.loads(meta_path.read_text())
        if m["identity"] in seen or "synthetic" not in m:
            continue
        seen.add(m["identity"])
        ident = Identity(**{k: tuple(v) if isinstance(v, list) else v for k, v in m["synthetic"]["identity"].items()})
        index.append(_write_clip(root, f"{m['identity']}_new", m["identity"], ident, make_clip(rng, ident, seconds, m["size"]), m["size"]))
        if len(index) >= identities:
            break
    (root / "index.json").write_text(json.dumps(index, indent=0))
    return index
