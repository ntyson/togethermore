"""Chunk-by-chunk generation with a KV cache: the animator's live inference loop."""

from __future__ import annotations

import torch

from .animator import Animator


def tau_schedule(steps: int, shift: float = 1.0, device=None) -> torch.Tensor:
    """Flow times from 0 (noise) to 1 (data). ``shift > 1`` spends more steps near the noisy end."""
    u = torch.linspace(0, 1, steps + 1, device=device)
    s = 1.0 - u  # "noise level" 1 -> 0
    s = shift * s / (1 + (shift - 1) * s)
    return 1.0 - s


class AnimatorStream:
    """Live motion generator for one session.

    ``generate(start, audio_feat)`` produces normalised motion for frames [start, start + n). Calling it with a
    ``start`` earlier than the end of what was generated rolls the cache back to ``start`` first, which is how
    interruptions and late-arriving speech are handled without a visible jump.
    """

    def __init__(
        self,
        model: Animator,
        src: torch.Tensor,
        style_ref: torch.Tensor | None = None,
        ctrl: torch.Tensor | None = None,
        steps: int | None = None,
        cfg_audio: float | None = None,
        ctx_noise: float | None = None,
        time_shift: float | None = None,
        seed: int = 0,
    ):
        self.model = model.eval()
        cfg = model.cfg
        self.steps = steps or cfg.steps
        self.cfg_audio = cfg.cfg_audio if cfg_audio is None else cfg_audio
        self.ctx_noise = cfg.ctx_noise if ctx_noise is None else ctx_noise
        self.time_shift = cfg.time_shift if time_shift is None else time_shift
        p = next(model.parameters())
        self.device, self.dtype = p.device, p.dtype
        self.gen = torch.Generator(device=self.device).manual_seed(seed)
        self.src = src.to(self.device, self.dtype).reshape(1, -1)
        with torch.no_grad():
            prefix = model.build_prefix(
                self.src,
                None if style_ref is None else style_ref.to(self.device, self.dtype)[None],
                None,
                None if ctrl is None else ctrl.to(self.device, self.dtype)[None],
            )
        self.prefix_kv = model.prefill(prefix)
        self.cache_kv: list[tuple[torch.Tensor, torch.Tensor]] | None = None
        self.cache_frames = torch.zeros(0, dtype=torch.long, device=self.device)
        self.end = 0  # first frame not yet generated

    @property
    def window(self) -> int:
        return self.model.cfg.ctx_chunks * self.model.cfg.chunk

    def truncate(self, frame: int) -> None:
        """Forget generated motion at frames >= frame."""
        if self.cache_kv is not None:
            keep = self.cache_frames < frame
            self.cache_kv = [(k[:, :, keep], v[:, :, keep]) for k, v in self.cache_kv]
            self.cache_frames = self.cache_frames[keep]
        self.end = min(self.end, frame)

    def _trim(self, start: int) -> None:
        if self.cache_kv is None:
            return
        keep = self.cache_frames >= start - self.window
        self.cache_kv = [(k[:, :, keep], v[:, :, keep]) for k, v in self.cache_kv]
        self.cache_frames = self.cache_frames[keep]

    def _commit(self, x: torch.Tensor, frames: torch.Tensor, audio_tok: torch.Tensor) -> None:
        m = self.model
        a = self.ctx_noise
        x_ctx = (1 - a) * x + a * torch.randn(x.shape, generator=self.gen, device=self.device, dtype=self.dtype)
        tau_ctx = torch.full(x.shape[:2], 1 - a, device=self.device, dtype=self.dtype)
        kvs = m.step(x_ctx, tau_ctx, audio_tok, frames, self.prefix_kv, self.cache_kv, self.cache_frames, stream=0, collect=True)
        if self.cache_kv is None:
            self.cache_kv = kvs
        else:
            self.cache_kv = [(torch.cat([ck, k], 2), torch.cat([cv, v], 2)) for (ck, cv), (k, v) in zip(self.cache_kv, kvs)]
        self.cache_frames = torch.cat([self.cache_frames, frames])

    @torch.no_grad()
    def seed_static(self, n: int | None = None, audio_feat: torch.Tensor | None = None) -> None:
        """Pretend the person sat still in the photo pose for one chunk, so the first generated frames continue
        smoothly from the photo instead of jumping to an arbitrary pose. Uses frames [-n, 0)."""
        n = n or self.model.cfg.chunk
        frames = torch.arange(-n, 0, device=self.device)
        x = self.src[:, None].expand(1, n, -1)
        if audio_feat is None:
            audio_feat = torch.zeros(1, n, self.model.audio_cfg.dim, device=self.device, dtype=self.dtype)
        self._commit(x, frames, self.model._audio_tokens(audio_feat, None))

    @torch.no_grad()
    def generate(self, start: int, audio_feat: torch.Tensor, partner_feat: torch.Tensor | None = None) -> torch.Tensor:
        """audio_feat (1, n, audio_dim) for frames [start, start + n) -> normalised motion (1, n, Dm)."""
        m = self.model
        if start < self.end:
            self.truncate(start)
        self._trim(start)
        n = audio_feat.shape[1]
        frames = torch.arange(start, start + n, device=self.device)
        cond_tok = m._audio_tokens(audio_feat, partner_feat)
        use_cfg = self.cfg_audio != 1.0
        if use_cfg:
            drop = torch.tensor([False, True], device=self.device)
            tok = m._audio_tokens(audio_feat.expand(2, -1, -1), None if partner_feat is None else partner_feat.expand(2, -1, -1), drop)
        else:
            tok = cond_tok
        x = torch.randn(1, n, m.motion_dim, generator=self.gen, device=self.device, dtype=self.dtype)
        taus = tau_schedule(self.steps, self.time_shift, self.device)
        for i in range(self.steps):
            t0, t1 = float(taus[i]), float(taus[i + 1])
            xin = x.expand(2, -1, -1) if use_cfg else x
            tau = torch.full(xin.shape[:2], t0, device=self.device, dtype=self.dtype)
            v = m.step(xin, tau, tok, frames, self.prefix_kv, self.cache_kv, self.cache_frames, stream=1)
            if use_cfg:
                v = v[1:] + self.cfg_audio * (v[:1] - v[1:])
            x = x + (t1 - t0) * v
        self._commit(x, frames, cond_tok)
        self.end = start + n
        return x


@torch.no_grad()
def generate_offline(model: Animator, mel: torch.Tensor, src: torch.Tensor, style_ref=None, ctrl=None, partner_mel=None, chunk: int | None = None, **kw) -> torch.Tensor:
    """Generate motion for a whole utterance with the streaming loop. mel: (n_mels, 4 * (T + left + right)) covering
    frames [-left, T + right). Returns normalised motion (T, Dm)."""
    stream = AnimatorStream(model, src, style_ref, ctrl, **kw)
    feat = model.encode_audio(mel[None].to(stream.device, stream.dtype))
    pfeat = None if partner_mel is None else model.encode_audio(partner_mel[None].to(stream.device, stream.dtype))
    t = feat.shape[1]
    c = chunk or model.cfg.chunk
    stream.seed_static()
    out = []
    for s in range(0, t, c):
        e = min(t, s + c)
        out.append(stream.generate(s, feat[:, s:e], None if pfeat is None else pfeat[:, s:e]))
    return torch.cat(out, dim=1)[0]
