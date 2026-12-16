"""Stage B training objective: rectified-flow matching on chunks + smoothness + lip-sync expert loss."""

from __future__ import annotations

import torch

from .animator import Animator
from .sync import SyncExpert, sliding_windows


def animator_loss(
    model: Animator,
    batch: dict,
    sync: SyncExpert | None = None,
    expr_dims: list[int] | None = None,
    w_vel: float = 0.5,
    w_sync: float = 0.1,
) -> tuple[torch.Tensor, dict]:
    """batch keys:
    motion (B, T, Dm) normalised; mel (B, n_mels, m (T + L + R)); src (B, Dm); optional style (B, Tr, Dm),
    style_valid (B, Tr), ctrl (B, ctrl_dim), partner_mel like mel.
    """
    cfg = model.cfg
    x = batch["motion"]
    b, t, _ = x.shape
    c = cfg.chunk
    assert t % c == 0, "training window must be a whole number of chunks"
    nc = t // c
    dev = x.device

    def per_chunk(v):  # (B, nc) -> (B, T)
        return v.repeat_interleave(c, dim=1)

    tau = per_chunk(torch.sigmoid(torch.randn(b, nc, device=dev)))  # logit-normal flow time
    eps = torch.randn_like(x)
    x_t = tau[..., None] * x + (1 - tau[..., None]) * eps
    a_ctx = per_chunk(torch.rand(b, nc, device=dev) * cfg.ctx_noise_max)
    tau_ctx = 1 - a_ctx
    x_ctx = tau_ctx[..., None] * x + a_ctx[..., None] * torch.randn_like(x)

    src = batch["src"]
    weight = torch.ones(b, t, device=dev)
    if cfg.static_start_prob > 0 and nc > 1:
        static = torch.rand(b, device=dev) < cfg.static_start_prob
        if static.any():
            anchor = x[:, c - 1]  # chunk 1 continues from this frame: pretend the "photo" was it, held still
            src = torch.where(static[:, None], anchor, src)
            x_ctx = x_ctx.clone()
            x_ctx[:, :c] = torch.where(static[:, None, None], anchor[:, None].expand(-1, c, -1), x_ctx[:, :c])
            weight[:, :c] = torch.where(static[:, None], 0.0, 1.0)

    rnd = lambda p: torch.rand(b, device=dev) < p  # noqa: E731
    drop_audio, drop_style, drop_ctrl, drop_partner = rnd(cfg.p_drop_audio), rnd(cfg.p_drop_style), rnd(cfg.p_drop_ctrl), rnd(cfg.p_drop_partner)
    prefix = model.build_prefix(src, batch.get("style"), batch.get("style_valid"), batch.get("ctrl"), drop_style, drop_ctrl)
    feat = model.encode_audio(batch["mel"])
    pmel = batch.get("partner_mel")
    pfeat = None if pmel is None else model.encode_audio(pmel)
    v = model(x_ctx, x_t, tau_ctx, tau, feat, pfeat, prefix, drop_audio, drop_partner)

    target = x - eps
    l_fm = ((v.float() - target).pow(2).mean(-1) * weight).sum() / weight.sum()

    # Predicted clean motion; trust it more when the input was less noisy.
    x_hat = x_t + (1 - tau[..., None]) * v
    trust = tau * weight
    same_chunk = (torch.arange(t - 1, device=dev) // c) == (torch.arange(1, t, device=dev) // c)
    dv = (x_hat[:, 1:] - x_hat[:, :-1]) - (x[:, 1:] - x[:, :-1])
    w_pair = trust[:, 1:] * same_chunk
    l_vel = (dv.abs().mean(-1) * w_pair).sum() / w_pair.sum().clamp_min(1)
    loss = l_fm + w_vel * l_vel
    logs = {"fm": l_fm.detach(), "vel": l_vel.detach()}

    if sync is not None and w_sync > 0:
        w = sync.cfg.window
        mpf = model.audio_cfg.mels_per_frame
        left = model.audio_cfg.left_frames
        dims = expr_dims if expr_dims is not None else list(range(x.shape[-1]))
        m_win = sliding_windows(x_hat[..., dims], w)  # (B, T-w+1, w, D)
        mel = batch["mel"][..., left * mpf : (left + t) * mpf]
        mel_win = mel.unfold(-1, w * mpf, mpf).permute(0, 2, 1, 3)  # (B, T-w+1, n_mels, w*mpf)
        win_trust = trust.unfold(1, w, 1).amin(-1)  # a window is only as reliable as its noisiest frame
        speech = batch.get("speech_mask", torch.ones(b, t, device=dev)).unfold(1, w, 1).mean(-1)
        wt = win_trust * speech * (~drop_audio)[:, None]
        score = sync.score(mel_win.flatten(0, 1), m_win.flatten(0, 1)).view(b, -1)
        l_sync = ((1 - score) * wt).sum() / wt.sum().clamp_min(1)
        loss = loss + w_sync * l_sync
        logs["sync"] = l_sync.detach()
        logs["sync_score"] = ((score * wt).sum() / wt.sum().clamp_min(1)).detach()
    return loss, logs
