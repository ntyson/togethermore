"""Stage B: the animator, a block-causal flow-matching transformer from audio to motion.

Each frame is one token. Frames are grouped into chunks of ``C`` frames (320 ms by default) that are generated one at
a time with a few ODE steps, conditioned on

* the prefix: the photo's own motion (source state), style tokens (how this person moves, from a reference clip) and
  a control token (emotion, head-motion intensity, gaze),
* past motion (the KV cache of earlier chunks, a sliding window of ``ctx_chunks`` chunks),
* the speech audio of the chunk with ``right_frames`` of lookahead, and optionally the other person's audio.

Training uses the "clean + noisy streams" trick so every chunk of a window is trained in parallel with exactly the
visibility it has at inference time:

    tokens = [prefix | clean frames 0..T-1 | noisy frames 0..T-1]
    clean chunk j  sees prefix + clean chunks [j - ctx, j]
    noisy chunk j  sees prefix + clean chunks [j - ctx, j - 1] + itself

Attention uses a learned relative-position bias (no absolute positions), so a call can run for hours and a chunk can
start anywhere, e.g. right after an interruption rolled the cache back.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import torch
import torch.nn as nn
import torch.nn.functional as F

from ..audio.encoder import AudioEncoder
from ..config import AnimatorConfig, AudioConfig


def modulate(x, shift, scale):
    return x * (1 + scale) + shift


class TimestepEmbedder(nn.Module):
    def __init__(self, d: int, freq_dim: int = 256):
        super().__init__()
        self.freq_dim = freq_dim
        self.mlp = nn.Sequential(nn.Linear(freq_dim, d), nn.SiLU(), nn.Linear(d, d))

    def forward(self, tau: torch.Tensor) -> torch.Tensor:
        half = self.freq_dim // 2
        freqs = torch.exp(-math.log(10000) * torch.arange(half, device=tau.device, dtype=torch.float32) / half)
        args = (tau.float() * 1000.0)[..., None] * freqs
        emb = torch.cat([args.cos(), args.sin()], dim=-1)
        return self.mlp(emb.to(self.mlp[0].weight.dtype))


class RMSNorm(nn.Module):
    def __init__(self, d: int, eps: float = 1e-6):
        super().__init__()
        self.weight = nn.Parameter(torch.ones(d))
        self.eps = eps

    def forward(self, x):
        return x * torch.rsqrt(x.pow(2).mean(-1, keepdim=True) + self.eps) * self.weight


class Attention(nn.Module):
    def __init__(self, d: int, heads: int, dropout: float = 0.0):
        super().__init__()
        self.h = heads
        self.dh = d // heads
        self.qkv = nn.Linear(d, 3 * d)
        self.q_norm = RMSNorm(self.dh)
        self.k_norm = RMSNorm(self.dh)
        self.proj = nn.Linear(d, d)
        self.dropout = dropout

    def forward(self, x, bias, past_kv=None):
        b, n, _ = x.shape
        q, k, v = self.qkv(x).view(b, n, 3, self.h, self.dh).permute(2, 0, 3, 1, 4)
        q, k = self.q_norm(q), self.k_norm(k)
        own = (k, v)
        if past_kv is not None:
            pk, pv = past_kv
            k = torch.cat([pk.expand(b, -1, -1, -1), k], dim=2)
            v = torch.cat([pv.expand(b, -1, -1, -1), v], dim=2)
        out = F.scaled_dot_product_attention(q, k, v, attn_mask=bias.to(q.dtype), dropout_p=self.dropout if self.training else 0.0)
        return self.proj(out.transpose(1, 2).reshape(b, n, -1)), own


class Block(nn.Module):
    def __init__(self, d: int, heads: int, mlp_ratio: float, dropout: float = 0.0):
        super().__init__()
        self.norm1 = nn.LayerNorm(d, elementwise_affine=False, eps=1e-6)
        self.attn = Attention(d, heads, dropout)
        self.norm2 = nn.LayerNorm(d, elementwise_affine=False, eps=1e-6)
        hid = int(d * mlp_ratio)
        self.mlp = nn.Sequential(nn.Linear(d, hid), nn.GELU(approximate="tanh"), nn.Linear(hid, d))
        self.ada = nn.Sequential(nn.SiLU(), nn.Linear(d, 6 * d))
        nn.init.zeros_(self.ada[1].weight)
        nn.init.zeros_(self.ada[1].bias)

    def forward(self, x, c, bias, past_kv=None):
        s1, g1, a1, s2, g2, a2 = self.ada(c).chunk(6, dim=-1)
        h, own = self.attn(modulate(self.norm1(x), s1, g1), bias, past_kv)
        x = x + a1 * h
        x = x + a2 * self.mlp(modulate(self.norm2(x), s2, g2))
        return x, own


class RelPosBias(nn.Module):
    """Learned per-head bias on (query frame - key frame)."""

    def __init__(self, heads: int, max_back: int, max_fwd: int):
        super().__init__()
        self.max_back, self.max_fwd = max_back, max_fwd
        self.table = nn.Parameter(torch.zeros(heads, max_back + max_fwd + 1))

    def forward(self, dist: torch.Tensor) -> torch.Tensor:
        idx = dist.clamp(-self.max_fwd, self.max_back) + self.max_fwd
        return self.table[:, idx]  # (H, *dist.shape)


class StyleEncoder(nn.Module):
    """Reference motion clip -> a few style tokens (head-motion habits, expressiveness, smile, blink rate...)."""

    def __init__(self, motion_dim: int, d: int, n_tokens: int, depth: int, heads: int):
        super().__init__()
        self.inp = nn.Linear(2 * motion_dim, d)
        layer = nn.TransformerEncoderLayer(d, heads, 4 * d, dropout=0.0, activation="gelu", batch_first=True, norm_first=True)
        self.enc = nn.TransformerEncoder(layer, depth, enable_nested_tensor=False)
        self.queries = nn.Parameter(torch.randn(n_tokens, d) * 0.02)
        self.pool = nn.MultiheadAttention(d, heads, batch_first=True)
        self.out = nn.LayerNorm(d)

    def forward(self, ref: torch.Tensor, valid: torch.Tensor | None = None) -> torch.Tensor:
        vel = torch.cat([torch.zeros_like(ref[:, :1]), ref[:, 1:] - ref[:, :-1]], dim=1)
        h = self.inp(torch.cat([ref, vel], dim=-1))
        pad = None if valid is None else ~valid
        h = self.enc(h, src_key_padding_mask=pad)
        q = self.queries[None].expand(ref.shape[0], -1, -1)
        out, _ = self.pool(q, h, h, key_padding_mask=pad, need_weights=False)
        return self.out(out)


@dataclass
class Conditioning:
    prefix: torch.Tensor  # (B, P, d)


class Animator(nn.Module):
    def __init__(self, cfg: AnimatorConfig, audio_cfg: AudioConfig, motion_dim: int):
        super().__init__()
        self.cfg = cfg
        self.audio_cfg = audio_cfg
        self.motion_dim = motion_dim
        d = cfg.dim
        self.audio_enc = AudioEncoder(audio_cfg)
        self.audio_proj = nn.Linear(audio_cfg.dim, d)
        self.null_audio = nn.Parameter(torch.zeros(d))
        if cfg.partner_audio:
            self.partner_proj = nn.Linear(audio_cfg.dim, d)
            self.null_partner = nn.Parameter(torch.zeros(d))
        self.motion_in = nn.Linear(motion_dim, d)
        self.stream_emb = nn.Parameter(torch.zeros(2, d))  # 0: clean context, 1: noisy target
        self.src_proj = nn.Sequential(nn.Linear(motion_dim, d), nn.SiLU(), nn.Linear(d, d))
        self.style = StyleEncoder(motion_dim, d, cfg.style_tokens, cfg.style_depth, cfg.heads)
        self.null_style = nn.Parameter(torch.zeros(cfg.style_tokens, d))
        self.ctrl_proj = nn.Sequential(nn.Linear(cfg.ctrl_dim, d), nn.SiLU(), nn.Linear(d, d))
        self.null_ctrl = nn.Parameter(torch.zeros(d))
        self.prefix_type = nn.Parameter(torch.randn(3, d) * 0.02)
        self.t_embed = TimestepEmbedder(d)
        self.blocks = nn.ModuleList([Block(d, cfg.heads, cfg.mlp_ratio, cfg.dropout) for _ in range(cfg.depth)])
        c = cfg.chunk
        self.rel = nn.ModuleList([RelPosBias(cfg.heads, (cfg.ctx_chunks + 1) * c, c) for _ in range(cfg.depth)])
        self.final_norm = nn.LayerNorm(d, elementwise_affine=False, eps=1e-6)
        self.final_ada = nn.Sequential(nn.SiLU(), nn.Linear(d, 2 * d))
        self.final = nn.Linear(d, motion_dim)
        for m in (self.final_ada[1], self.final):
            nn.init.zeros_(m.weight)
            nn.init.zeros_(m.bias)

    @property
    def prefix_len(self) -> int:
        return self.cfg.style_tokens + 2

    # ----- conditioning -------------------------------------------------------------------------------------------
    def encode_audio(self, mel: torch.Tensor) -> torch.Tensor:
        return self.audio_enc(mel)

    def build_prefix(self, src, style_ref=None, style_valid=None, ctrl=None, drop_style=None, drop_ctrl=None) -> torch.Tensor:
        """src (B, Dm) normalised photo motion; style_ref (B, Tr, Dm) or None; ctrl (B, ctrl_dim) or None."""
        b = src.shape[0]
        src_tok = self.src_proj(src)[:, None] + self.prefix_type[0]
        null_style = self.null_style[None].expand(b, -1, -1)
        if style_ref is None:
            style = null_style
        else:
            style = self.style(style_ref, style_valid)
            if drop_style is not None:
                style = torch.where(drop_style[:, None, None], null_style, style)
        style = style + self.prefix_type[1]
        null_ctrl = self.null_ctrl[None].expand(b, -1)
        if ctrl is None:
            ctrl_tok = null_ctrl
        else:
            ctrl_tok = self.ctrl_proj(ctrl)
            if drop_ctrl is not None:
                ctrl_tok = torch.where(drop_ctrl[:, None], null_ctrl, ctrl_tok)
        ctrl_tok = ctrl_tok[:, None] + self.prefix_type[2]
        return torch.cat([src_tok, style, ctrl_tok], dim=1)

    def _audio_tokens(self, feat, partner, drop=None, drop_partner=None):
        """Per-frame conditioning added to motion tokens: speech (+ partner) audio, or their null embeddings."""
        a = self.audio_proj(feat)
        if drop is not None:
            a = torch.where(drop[:, None, None], self.null_audio.to(a.dtype), a)
        if self.cfg.partner_audio:
            if partner is None:
                p = self.null_partner.to(a.dtype).expand_as(a)
            else:
                p = self.partner_proj(partner)
                if drop_partner is not None:
                    p = torch.where(drop_partner[:, None, None], self.null_partner.to(a.dtype), p)
            a = a + p
        return a

    # ----- training forward -----------------------------------------------------------------------------------------
    def train_bias(self, layer: int, t: int, device) -> torch.Tensor:
        """(H, L, L) additive attention bias (relative positions + -inf for invisible pairs), L = P + 2T."""
        c, ctx, p = self.cfg.chunk, self.cfg.ctx_chunks, self.prefix_len
        frames = torch.arange(t, device=device)
        chunk = frames // c
        cq, ck = chunk[:, None], chunk[None, :]
        clean_clean = (ck <= cq) & (ck >= cq - ctx)
        noisy_clean = (ck < cq) & (ck >= cq - ctx)
        noisy_noisy = ck == cq
        allowed = torch.zeros(p + 2 * t, p + 2 * t, dtype=torch.bool, device=device)
        allowed[:, :p] = True
        allowed[p : p + t, p : p + t] = clean_clean
        allowed[p + t :, p : p + t] = noisy_clean
        allowed[p + t :, p + t :] = noisy_noisy
        rel = self.rel[layer](frames[:, None] - frames[None, :])  # (H, T, T)
        bias = torch.zeros(self.cfg.heads, p + 2 * t, p + 2 * t, device=device)
        bias[:, p:, p:] = rel.repeat(1, 2, 2)
        return bias.masked_fill(~allowed, float("-inf"))

    def forward(self, x_ctx, x_noisy, tau_ctx, tau, audio_feat, partner_feat, prefix, drop_audio=None, drop_partner=None):
        """Returns the predicted velocity for every noisy frame: (B, T, Dm)."""
        b, t, _ = x_noisy.shape
        a_clean = self._audio_tokens(audio_feat, partner_feat, None, drop_partner)
        a_noisy = self._audio_tokens(audio_feat, partner_feat, drop_audio, drop_partner)
        clean = self.motion_in(x_ctx) + a_clean + self.stream_emb[0]
        noisy = self.motion_in(x_noisy) + a_noisy + self.stream_emb[1]
        x = torch.cat([prefix, clean, noisy], dim=1)
        ones = torch.ones(b, prefix.shape[1], device=x.device)
        cond = self.t_embed(torch.cat([ones, tau_ctx, tau], dim=1))
        for i, blk in enumerate(self.blocks):
            x, _ = blk(x, cond, self.train_bias(i, t, x.device)[None])
        h = x[:, -t:]
        shift, scale = self.final_ada(cond[:, -t:]).chunk(2, dim=-1)
        return self.final(modulate(self.final_norm(h), shift, scale))

    # ----- streaming inference --------------------------------------------------------------------------------------
    @torch.no_grad()
    def prefill(self, prefix: torch.Tensor) -> list[tuple[torch.Tensor, torch.Tensor]]:
        """Run the prefix alone and return each layer's keys/values."""
        p = prefix.shape[1]
        cond = self.t_embed(torch.ones(prefix.shape[0], p, device=prefix.device))
        bias = torch.zeros(1, self.cfg.heads, p, p, device=prefix.device)
        x, kvs = prefix, []
        for blk in self.blocks:
            x, own = blk(x, cond, bias)
            kvs.append(own)
        return kvs

    def step(self, x_in, tau, audio_tok, frames, prefix_kv, cache_kv, cache_frames, stream: int, collect: bool = False):
        """One pass for a chunk of tokens against the prefix + cached clean frames.

        x_in (B, n, Dm); tau (B, n); audio_tok (B, n, d); frames (n,) absolute frame indices; cache_kv per layer
        (K, V) of shape (1, H, N, dh) or None; cache_frames (N,). Returns velocity (stream 1) or the per-layer K/V
        of these tokens (``collect``, used to commit a chunk to the cache).
        """
        b, n, _ = x_in.shape
        x = self.motion_in(x_in) + audio_tok + self.stream_emb[stream]
        cond = self.t_embed(tau)
        p = self.prefix_len
        own_rel = frames[:, None] - frames[None, :]
        collected = []
        for i, blk in enumerate(self.blocks):
            pk, pv = prefix_kv[i]
            parts_bias = [torch.zeros(self.cfg.heads, n, p, device=x.device)]
            if cache_kv is not None and cache_frames.numel() > 0:
                ck, cv = cache_kv[i]
                pk, pv = torch.cat([pk, ck], dim=2), torch.cat([pv, cv], dim=2)
                parts_bias.append(self.rel[i](frames[:, None] - cache_frames[None, :]))
            parts_bias.append(self.rel[i](own_rel))
            bias = torch.cat(parts_bias, dim=-1)[None]
            x, own = blk(x, cond, bias, past_kv=(pk, pv))
            if collect:
                collected.append(own)
        if collect:
            return collected
        shift, scale = self.final_ada(cond).chunk(2, dim=-1)
        return self.final(modulate(self.final_norm(x), shift, scale))

    def num_params(self) -> int:
        return sum(p.numel() for p in self.parameters())
