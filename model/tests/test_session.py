import numpy as np
import torch
import pytest

SPF = 640


def _speech(seconds, f=220.0):
    t = np.arange(int(seconds * 16000)) / 16000
    return (0.3 * np.sin(2 * np.pi * f * t)).astype(np.float32)


def test_idle_frames(engine, identity):
    s = engine.new_session(identity, watermark=False)
    frames = [s.read_frame_sync() for _ in range(10)]
    size = engine.cfg.renderer.output_size
    assert [f.index for f in frames] == list(range(10))
    assert all(f.rgb.shape == (size, size, 3) and f.rgb.dtype == np.uint8 for f in frames)
    assert not any(f.speaking for f in frames) and all(np.all(f.audio == 0) for f in frames)


def test_speech_is_scheduled_after_safety_margin_and_stays_aligned(engine, identity):
    s = engine.new_session(identity, watermark=False, safety_frames=3)
    for _ in range(5):
        s.read_frame_sync()
    x = _speech(1.0)
    s.push_audio(x)  # played == 5 -> speech starts at frame 8
    out = [s.read_frame_sync() for _ in range(40)]
    start = 8
    audio = np.concatenate([f.audio for f in out])  # frames 5..44
    got = audio[(start - 5) * SPF : (start - 5) * SPF + len(x)]
    assert np.allclose(got, x, atol=1e-6)
    flags = {f.index: f.speaking for f in out}
    assert not flags[7] and flags[8] and flags[start + 24] and not flags[start + 26]


def test_pcm16_bytes_and_continuation(engine, identity):
    s = engine.new_session(identity, watermark=False)
    x = _speech(0.5)
    pcm = (x * 32767).astype("<i2").tobytes()
    s.push_audio(pcm[: len(pcm) // 2])
    s.read_frame_sync()
    s.push_audio(pcm[len(pcm) // 2 :])  # continues the same utterance without a gap
    out = np.concatenate([s.read_frame_sync().audio for _ in range(25)])
    nz = np.flatnonzero(np.abs(out) > 1e-4)
    assert nz[-1] - nz[0] + 1 >= len(x) - 64


def test_clear_cuts_speech_and_rolls_back(engine, identity):
    s = engine.new_session(identity, watermark=False, safety_frames=2)
    s.push_audio(_speech(2.0))
    for _ in range(12):
        s.read_frame_sync()
    for _ in range(3):  # generate ahead so the clear has frames to roll back
        s.generate_once(force=True)
    s.clear()
    cut = s.played + 2
    rest = [s.read_frame_sync() for _ in range(15)]
    for f in rest:
        if f.index >= cut:
            assert not f.speaking and np.all(f.audio == 0), f.index
    assert any(f.speaking for f in rest if f.index < cut)
    assert s.stats["rollbacks"] >= 1


def test_late_speech_rolls_back_idle_frames(engine, identity):
    s = engine.new_session(identity, watermark=False, safety_frames=2)
    s.read_frame_sync()
    for _ in range(3):
        s.generate_once(force=True)  # idle frames far ahead
    assert s.generated > 6
    s.push_audio(_speech(0.4))
    assert s.rollback_to == s.played + 2
    out = [s.read_frame_sync() for _ in range(10)]
    assert out[2].speaking and np.any(out[2].audio != 0)  # speech starts right after the safety margin


def test_worker_thread_mode(engine, identity):
    s = engine.new_session(identity).start()
    try:
        s.push_audio(_speech(0.3))
        got = [s.read_frame(timeout=5.0) for _ in range(12)]
        assert all(g is not None for g in got)
        assert [g.index for g in got] == list(range(12))
    finally:
        s.close()


def test_render_offline(engine, identity):
    inp = _speech(0.6)
    frames, audio = engine.render_offline(identity, inp, watermark=False)
    assert frames.shape[0] * SPF == len(audio) and frames.shape[0] >= 15
    assert np.allclose(audio[: len(inp)], inp, atol=1e-6)  # frame k carries input samples [k * SPF, (k + 1) * SPF)
    f2, _, motion = engine.render_offline(identity, inp, watermark=False, return_motion=True)
    assert motion.shape == (len(f2), engine.spec.dim) and np.isfinite(motion).all()
    assert np.abs(engine.render(identity, torch.from_numpy(motion[:2])).astype(int) - f2[:2].astype(int)).max() <= 1


def test_identity_save_load_roundtrip(engine, identity, tmp_path):
    identity.save(tmp_path / "id.pt")
    again = engine.load_identity(tmp_path / "id.pt")
    s1 = engine.new_session(identity, watermark=False, seed=3)
    s2 = engine.new_session(again, watermark=False, seed=3)
    a, b = s1.read_frame_sync().rgb.astype(int), s2.read_frame_sync().rgb.astype(int)
    assert np.abs(a - b).max() <= 2  # appearance volume is stored in fp16


@pytest.mark.parametrize("opts", [{"emotion": "happy"}, {"head_intensity": 0.5, "head_motion_scale": 0.5}, {"lock_framing": False}, {"cfg_audio": 1.5, "steps": 2}])
def test_session_options(engine, identity, opts):
    s = engine.new_session(identity, watermark=False, **opts)
    assert s.read_frame_sync().rgb.shape[-1] == 3


def test_identity_from_already_cropped_photo(engine, synth_clip):
    ident = engine.create_identity(synth_clip["frames"][0], already_cropped=True)
    s = engine.cfg.renderer.output_size
    assert ident.portrait.shape[:2] == (s, s)


def test_odd_length_pcm_chunks(engine, identity):
    from tmavatar.audio.features import pcm16_to_float

    sess = engine.new_session(identity)
    data = (np.random.default_rng(0).standard_normal(3001) * 3000).astype("<i2").tobytes()
    for a, b in [(0, 1), (1, 1001), (1001, 1002), (1002, 4501), (4501, len(data))]:
        sess.push_audio(data[a:b])
    start = sess.opts.safety_frames * engine.cfg.audio.samples_per_frame
    got = sess.speech.buf[start - sess.speech.offset : start - sess.speech.offset + 3001]
    assert np.array_equal(got, pcm16_to_float(data))
    sess.close()
