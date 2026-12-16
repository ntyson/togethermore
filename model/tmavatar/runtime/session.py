"""A live avatar session: speech audio in, lip-synced frames + the same audio out, at 25 fps.

Timeline model
--------------
Everything is indexed by video frame ``f`` (40 ms, 640 samples). ``played`` frames have been handed to the transport;
``generated`` frames exist (rendered) and sit in a small buffer ahead of the playhead. Speech audio is written onto an
audio timeline: an utterance that starts while the avatar is idle is placed at the first frame that can still change
(``played + safety``); if idle frames were already generated beyond that point, they are rolled back and regenerated
with the speech. ``clear()`` (barge-in) cuts the timeline at the same point and rolls back, so the avatar stops talking
within ``safety`` frames and the animator continues smoothly from what was actually shown.

The transport reads frames with ``read_frame()``; each frame carries exactly its 40 ms of audio, so audio and video can
never drift apart. A background worker keeps the buffer filled; ``read_frame_sync()`` does it inline (offline/tests).
"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass

import numpy as np
import torch

from ..audio.features import mel_segment_samples, pcm16_to_float
from ..motion.representation import make_controls
from ..motion.stream import AnimatorStream


@dataclass
class SessionOptions:
    emotion: str | None = None  # e.g. "happy" for a warm, gentle demeanour; None lets the model follow the audio
    emotion_intensity: float = 1.0
    head_intensity: float | None = None  # 1.0 = average talker, 0.6 = calm
    head_motion_scale: float = 1.0  # post-hoc scaling of head rotation away from the photo pose
    lock_framing: bool = True  # keep the head near the photo's position/scale on long calls
    use_style: bool = True  # use the identity's capture-video speaking style when available
    steps: int | None = None
    cfg_audio: float | None = None
    seed: int = 0
    safety_frames: int = 3  # frames between the playhead and the first frame that may still change (covers compute)
    watermark: bool = True


@dataclass
class Frame:
    index: int
    rgb: np.ndarray  # (H, W, 3) uint8
    audio: np.ndarray  # (spf,) float32, the 40 ms that play with this frame
    speaking: bool
    motion: np.ndarray | None = None  # (Dm,) raw motion that drove this frame (for logging, analysis, other renderers)

    def pcm16(self) -> bytes:
        return (np.clip(self.audio, -1, 1) * 32767).astype("<i2").tobytes()


class _Timeline:
    """Growable mono audio timeline addressed by absolute sample index."""

    def __init__(self):
        self.buf = np.zeros(0, dtype=np.float32)
        self.offset = 0

    @property
    def end(self) -> int:
        return self.offset + len(self.buf)

    def write(self, start: int, x: np.ndarray) -> None:
        if start < self.offset:  # never write into trimmed history
            x = x[self.offset - start :]
            start = self.offset
        end = start + len(x)
        if end > self.end:
            self.buf = np.concatenate([self.buf, np.zeros(end - self.end, dtype=np.float32)])
        self.buf[start - self.offset : end - self.offset] = x

    def zero_from(self, start: int) -> None:
        if start < self.end:
            self.buf[max(0, start - self.offset) :] = 0

    def read(self, s0: int, s1: int) -> np.ndarray:
        out = np.zeros(s1 - s0, dtype=np.float32)
        a0, a1 = max(s0, self.offset), min(s1, self.end)
        if a1 > a0:
            out[a0 - s0 : a1 - s0] = self.buf[a0 - self.offset : a1 - self.offset]
        return out

    def trim(self, before: int) -> None:
        if before > self.offset:
            cut = min(before - self.offset, len(self.buf))
            self.buf = self.buf[cut:]
            self.offset += cut


class StreamingSession:
    def __init__(self, engine, identity, opts: SessionOptions):
        self.engine = engine
        self.identity = identity
        self.opts = opts
        cfg = engine.cfg
        self.acfg = cfg.audio
        self.spf = cfg.audio.samples_per_frame
        self.chunk = cfg.animator.chunk
        norm = engine.normalizer
        src = norm.normalize(identity.src_motion.to(engine.device))
        style = None
        if opts.use_style and identity.style_ref is not None:
            ref = identity.style_ref
            n = cfg.animator.style_frames
            if len(ref) > n:  # the style encoder was trained on clips of this length: take the middle stretch
                s = (len(ref) - n) // 2
                ref = ref[s : s + n]
            style = norm.normalize(ref.to(engine.device))
        ctrl = make_controls(opts.emotion, opts.emotion_intensity, opts.head_intensity)
        self.stream = AnimatorStream(engine.animator, src, style, ctrl, steps=opts.steps, cfg_audio=opts.cfg_audio, seed=opts.seed)
        with engine.gpu_lock:
            self.stream.seed_static()
        self.src_raw = identity.src_motion.to(engine.device).float()

        self.cond = threading.Condition(threading.RLock())
        self.speech = _Timeline()
        self.partner = _Timeline()
        self._carry = {"speech": b"", "partner": b""}  # a PCM16 sample split across two network chunks
        self.intervals: list[list[int]] = []  # scheduled speech [start, end) in samples
        self.speech_end = 0
        self.played = 0
        self.generated = 0
        self.inflight_end: int | None = None
        self.rollback_to: int | None = None
        self.frames: dict[int, np.ndarray] = {}
        self.motions: dict[int, np.ndarray] = {}
        self.closed = False
        self.stats = {"chunks": 0, "rollbacks": 0, "underruns": 0, "gen_ms": 0.0}
        self._worker: threading.Thread | None = None

    # ---- input -----------------------------------------------------------------------------------------------------
    def _to_float(self, track: str, pcm: bytes | np.ndarray) -> np.ndarray:
        if not isinstance(pcm, (bytes, bytearray, memoryview)):
            return np.asarray(pcm, dtype=np.float32)
        data = self._carry[track] + bytes(pcm)
        even = len(data) & ~1
        self._carry[track] = data[even:]
        return pcm16_to_float(data[:even])

    def push_audio(self, pcm: bytes | np.ndarray) -> None:
        """Speech to say (16 kHz mono; PCM16 bytes or float32). Appends to the current utterance or starts a new one.
        Byte chunks may have any length (streamed TTS can split a sample across chunks)."""
        with self.cond:
            x = self._to_float("speech", pcm)
            if len(x) == 0:
                return
            cut = (self.played + self.opts.safety_frames) * self.spf
            start = self.speech_end if self.speech_end >= cut else cut
            self.speech.write(start, x)
            if self.intervals and self.intervals[-1][1] >= start:
                self.intervals[-1][1] = start + len(x)
            else:
                self.intervals.append([start, start + len(x)])
            self.speech_end = start + len(x)
            self._request_rollback(start // self.spf)
            self.cond.notify_all()

    def push_partner_audio(self, pcm: bytes | np.ndarray) -> None:
        """The other person's live microphone audio (optional): drives listening reactions."""
        with self.cond:
            x = self._to_float("partner", pcm)
            self.partner.write(max(self.partner.end, self.played * self.spf), x)

    def clear(self) -> None:
        """Barge-in: drop all speech not yet shown; the face settles from where it is."""
        with self.cond:
            self._carry["speech"] = b""
            cut_frame = self.played + self.opts.safety_frames
            cut = cut_frame * self.spf
            self.speech.zero_from(cut)
            self.intervals = [[s, min(e, cut)] for s, e in self.intervals if s < cut]
            self.speech_end = min(self.speech_end, cut)
            self._request_rollback(cut_frame)
            self.cond.notify_all()

    def _request_rollback(self, frame: int) -> None:
        horizon = max(self.generated, self.inflight_end or 0)
        if frame < horizon:
            frame = max(frame, self.played)
            self.rollback_to = frame if self.rollback_to is None else min(self.rollback_to, frame)

    def _apply_rollback(self) -> None:
        if self.rollback_to is None:
            return
        rb = self.rollback_to
        for f in [f for f in self.frames if f >= rb]:
            del self.frames[f]
            self.motions.pop(f, None)
        if self.generated > rb:
            self.stats["rollbacks"] += 1
        self.generated = min(self.generated, rb)
        self.rollback_to = None

    # ---- generation ------------------------------------------------------------------------------------------------
    def generate_once(self, force: bool = False) -> bool:
        """Generate the next chunk if the buffer needs it. Returns True if a chunk was produced."""
        a = self.acfg
        with self.cond:
            if self.closed:
                return False
            self._apply_rollback()
            start = self.generated
            ahead = start - self.played
            if not force and ahead >= self.opts.safety_frames + self.chunk:
                return False
            n = self.chunk
            s0, s1 = mel_segment_samples(a, start - a.left_frames, start + n + a.right_frames)
            waiting_for_speech = start * self.spf < self.speech_end < s1
            if not force and waiting_for_speech and ahead > self.opts.safety_frames:
                return False  # speech is streaming in; give it a moment while we still have slack
            seg = self.speech.read(s0, s1)
            pseg = self.partner.read(s0, s1) if self.partner.end > s0 else None
            self.inflight_end = start + n
        t0 = time.perf_counter()
        eng = self.engine
        with eng.gpu_lock, torch.no_grad():
            feat = eng.audio_features(seg)
            pfeat = eng.audio_features(pseg) if pseg is not None else None
            with eng.autocast():
                x = self.stream.generate(start, feat, pfeat)
            raw = self._postprocess(eng.normalizer.denormalize(x[0].float()))
            rgb = eng.render(self.identity, raw)
        raw_np = raw.float().cpu().numpy()
        with self.cond:
            limit = start + n
            if self.rollback_to is not None and self.rollback_to < limit:
                limit = max(start, self.rollback_to)
            if self.generated == start:
                for i in range(start, limit):
                    self.frames[i] = rgb[i - start]
                    self.motions[i] = raw_np[i - start]
                self.generated = limit
            self.inflight_end = None
            self._apply_rollback()
            self.stats["chunks"] += 1
            self.stats["gen_ms"] = 0.9 * self.stats["gen_ms"] + 0.1 * (time.perf_counter() - t0) * 1000 if self.stats["chunks"] > 1 else (time.perf_counter() - t0) * 1000
            self.cond.notify_all()
        return True

    def _postprocess(self, raw: torch.Tensor) -> torch.Tensor:
        spec = self.engine.spec
        src = self.src_raw
        raw = raw.clone()
        pose = raw[:, spec.pose]
        if self.opts.head_motion_scale != 1.0:
            pose = src[spec.pose] + self.opts.head_motion_scale * (pose - src[spec.pose])
        if self.opts.lock_framing:
            lim = torch.tensor([20.0, 30.0, 15.0], device=raw.device)
            pose = src[spec.pose] + (pose - src[spec.pose]).clamp(-lim, lim)
            raw[:, spec.t] = src[spec.t] + (raw[:, spec.t] - src[spec.t]).clamp(-0.06, 0.06)
            raw[:, spec.scale] = src[spec.scale] * (raw[:, spec.scale] / src[spec.scale]).clamp(0.94, 1.06)
        raw[:, spec.pose] = pose
        return raw

    # ---- output ----------------------------------------------------------------------------------------------------
    def _is_speech(self, s0: int, s1: int) -> bool:
        return any(s < s1 and e > s0 for s, e in self.intervals)

    def _pop_frame(self) -> Frame:
        idx = self.played
        rgb = self.frames.pop(idx)
        s0, s1 = idx * self.spf, (idx + 1) * self.spf
        f = Frame(idx, rgb, self.speech.read(s0, s1), self._is_speech(s0, s1), self.motions.pop(idx, None))
        self.played += 1
        keep = (self.played - self.acfg.left_frames - 2) * self.spf - self.acfg.win_length
        self.speech.trim(keep)
        self.partner.trim(keep)
        self.intervals = [iv for iv in self.intervals if iv[1] > keep]
        self.cond.notify_all()
        if self.opts.watermark and self.engine.watermark is not None:
            f.rgb = self.engine.watermark.apply(f.rgb)
        return f

    def read_frame(self, timeout: float | None = 0.2) -> Frame | None:
        """Next frame for the transport, or None if it is not ready yet (an underrun; try again shortly)."""
        with self.cond:
            if self.played not in self.frames and timeout:
                self.cond.wait_for(lambda: self.played in self.frames or self.closed, timeout)
            if self.played not in self.frames:
                self.stats["underruns"] += 1
                return None
            return self._pop_frame()

    def read_frame_sync(self) -> Frame:
        """Generate inline as needed (no worker thread): offline rendering and tests."""
        while self.played not in self.frames:
            if not self.generate_once(force=True):
                raise RuntimeError("session closed")
        with self.cond:
            return self._pop_frame()

    @property
    def speaking_until(self) -> int:
        """Frame index at which scheduled speech ends."""
        return -(-self.speech_end // self.spf)

    # ---- worker ----------------------------------------------------------------------------------------------------
    def start(self) -> "StreamingSession":
        if self._worker is None:
            self._worker = threading.Thread(target=self._run, name=f"avatar-{self.identity.id[:8]}", daemon=True)
            self._worker.start()
        return self

    def _run(self) -> None:
        while not self.closed:
            try:
                did = self.generate_once()
            except Exception as err:  # surface to the transport instead of dying silently
                self.error = err
                self.closed = True
                with self.cond:
                    self.cond.notify_all()
                raise
            if not did:
                with self.cond:
                    self.cond.wait(timeout=0.01)

    def close(self) -> None:
        with self.cond:
            self.closed = True
            self.cond.notify_all()
        if self._worker is not None and self._worker is not threading.current_thread():
            self._worker.join(timeout=2)
