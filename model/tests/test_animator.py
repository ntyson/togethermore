import torch

from tmavatar import checkpoint as ckpt
from tmavatar.motion.objective import animator_loss
from tmavatar.motion.stream import AnimatorStream, generate_offline, tau_schedule

from .conftest import _perturb


def _model(cfg, seed=0):
    torch.manual_seed(seed)
    return _perturb(ckpt.build_animator(cfg), 0.05).eval()


def test_streaming_matches_parallel_training_path(tiny_cfg):
    """The KV-cache loop must compute exactly what the block-causal training forward computes, including the
    sliding context window (train_chunks > ctx_chunks in the tiny config)."""
    m = _model(tiny_cfg)
    a, c = tiny_cfg.audio, tiny_cfg.animator.chunk
    nc = tiny_cfg.animator.train_chunks
    assert nc > tiny_cfg.animator.ctx_chunks
    t, d = nc * c, m.motion_dim
    x_ctx, x_noisy = torch.randn(1, t, d), torch.randn(1, t, d)
    tau_ctx = torch.full((1, t), 0.97)
    tau = torch.rand(1, nc).repeat_interleave(c, 1)
    mel = torch.randn(1, a.n_mels, a.mels_per_frame * (t + a.left_frames + a.right_frames))
    with torch.no_grad():
        prefix = m.build_prefix(torch.randn(1, d), torch.randn(1, 30, d), None, torch.randn(1, tiny_cfg.animator.ctrl_dim))
        feat = m.encode_audio(mel)
        v_train = m(x_ctx, x_noisy, tau_ctx, tau, feat, None, prefix)
        pkv = m.prefill(prefix)
        tok = m._audio_tokens(feat, None)
        cache, frames = None, torch.zeros(0, dtype=torch.long)
        for j in range(nc):
            fr = torch.arange(j * c, (j + 1) * c)
            keep = frames >= j * c - tiny_cfg.animator.ctx_chunks * c
            if cache is not None:
                cache = [(k[:, :, keep], v[:, :, keep]) for k, v in cache]
            frames = frames[keep]
            v = m.step(x_noisy[:, fr], tau[:, fr], tok[:, fr], fr, pkv, cache, frames, stream=1)
            assert torch.allclose(v, v_train[:, fr], atol=1e-4), f"chunk {j}"
            kv = m.step(x_ctx[:, fr], tau_ctx[:, fr], tok[:, fr], fr, pkv, cache, frames, stream=0, collect=True)
            cache = kv if cache is None else [(torch.cat([a1, b1], 2), torch.cat([a2, b2], 2)) for (a1, a2), (b1, b2) in zip(cache, kv)]
            frames = torch.cat([frames, fr])


def test_noisy_chunks_cannot_see_their_own_or_future_clean_frames(tiny_cfg):
    m = _model(tiny_cfg)
    c, p, t = tiny_cfg.animator.chunk, m.prefix_len, 3 * tiny_cfg.animator.chunk
    bias = m.train_bias(0, t, "cpu")
    noisy_rows = bias[0, p + t :, p : p + t]  # noisy queries x clean keys
    for q in range(t):
        for k in range(t):
            visible = torch.isfinite(noisy_rows[q, k])
            assert bool(visible) == (k // c < q // c), (q, k)


def test_rollback_keeps_past_and_drops_future(tiny_cfg):
    m = _model(tiny_cfg)
    c = tiny_cfg.animator.chunk
    s = AnimatorStream(m, torch.zeros(m.motion_dim), steps=2)
    s.seed_static()
    feat = torch.zeros(1, c, tiny_cfg.audio.dim)
    for j in range(4):
        s.generate(j * c, feat)
    s.generate(2 * c + 1, feat)  # e.g. speech arrived: regenerate from mid-chunk
    assert s.cache_frames.max() == 2 * c + c and (s.cache_frames <= 3 * c).all()
    assert int((s.cache_frames == 2 * c).sum()) == 1  # frame kept once, not duplicated
    assert s.end == 3 * c + 1


def test_generate_offline_and_cfg(tiny_cfg):
    m = _model(tiny_cfg)
    a = tiny_cfg.audio
    t = 11
    mel = torch.randn(a.n_mels, a.mels_per_frame * (t + a.left_frames + a.right_frames))
    out = generate_offline(m, mel, torch.zeros(m.motion_dim), steps=3, cfg_audio=2.0)
    assert out.shape == (t, m.motion_dim) and torch.isfinite(out).all()


def test_tau_schedule_monotone():
    for shift in (1.0, 3.0):
        s = tau_schedule(6, shift)
        assert s[0] == 0 and abs(float(s[-1]) - 1) < 1e-6 and (s[1:] > s[:-1]).all()


def test_animator_loss_backward_with_sync(tiny_cfg):
    torch.manual_seed(0)
    m = _perturb(ckpt.build_animator(tiny_cfg)).train()  # adaLN-Zero blocks pass no gradient upstream at exact init
    sync = ckpt.build_sync(tiny_cfg).eval().requires_grad_(False)
    spec = ckpt.spec_for(tiny_cfg)
    a, an = tiny_cfg.audio, tiny_cfg.animator
    b, t = 3, an.chunk * an.train_chunks
    batch = {
        "motion": torch.randn(b, t, spec.dim),
        "mel": torch.randn(b, a.n_mels, a.mels_per_frame * (t + a.left_frames + a.right_frames)),
        "src": torch.randn(b, spec.dim),
        "style": torch.randn(b, an.style_frames, spec.dim),
        "style_valid": torch.ones(b, an.style_frames, dtype=torch.bool),
        "ctrl": torch.zeros(b, an.ctrl_dim),
        "speech_mask": torch.ones(b, t),
    }
    loss, logs = animator_loss(m, batch, sync, spec.expression_dims)
    loss.backward()
    assert torch.isfinite(loss) and logs["sync"] > 0
    assert m.audio_enc.window_mlp[0].weight.grad.abs().sum() > 0
    assert m.style.inp.weight.grad.abs().sum() > 0
