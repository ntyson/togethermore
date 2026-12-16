import numpy as np
import torch

from tmavatar.audio.encoder import AudioEncoder
from tmavatar.audio.features import LogMel, mel_for_frames


def test_four_mel_frames_per_video_frame(tiny_cfg):
    lm = LogMel(tiny_cfg.audio)
    wav = torch.randn(1, 640 * 25) * 0.1
    assert lm(wav).shape == (1, tiny_cfg.audio.n_mels, 100)


def test_chunked_mel_equals_whole_utterance(tiny_cfg):
    """Streaming computes mel per chunk from the timeline; it must equal the offline mel exactly."""
    lm = LogMel(tiny_cfg.audio)
    wav = torch.randn(640 * 30) * 0.1
    whole = lm(wav[None])[0]
    parts = torch.cat([mel_for_frames(lm, wav, f, f + 4) for f in range(0, 28, 4)], dim=-1)
    assert torch.allclose(whole[:, : parts.shape[-1]], parts, atol=1e-5)


def test_audio_encoder_is_local(tiny_cfg):
    """Frame t's feature depends only on frames [t - left, t + right]: the property that makes streaming exact."""
    a = tiny_cfg.audio
    enc = AudioEncoder(a).eval()
    t = 10
    mel = torch.randn(1, a.n_mels, a.mels_per_frame * (t + a.left_frames + a.right_frames))
    out = enc(mel)
    assert out.shape == (1, t, a.dim)
    mel2 = mel.clone()
    last_in = (a.left_frames + 5 + a.right_frames + 1) * a.mels_per_frame  # first mel frame frame-5 can't see
    mel2[..., last_in:] = torch.randn_like(mel2[..., last_in:])
    out2 = enc(mel2)
    assert torch.allclose(out[:, :6], out2[:, :6], atol=1e-6)
    assert not torch.allclose(out[:, 6:], out2[:, 6:])


def test_silence_is_finite(tiny_cfg):
    lm = LogMel(tiny_cfg.audio)
    m = lm(torch.zeros(1, 6400))
    assert torch.isfinite(m).all() and np.isclose(float(m.max()), float(m.min()))
