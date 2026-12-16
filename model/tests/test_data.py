import json
import subprocess

import numpy as np
import torch

from tmavatar import checkpoint as ckpt
from tmavatar.data.datasets import MotionWindows, RendererPairs, SyncWindows, load_index
from tmavatar.data.preprocess import process_video
from tmavatar.data.synthetic import make_clip, measure_mouth_open, random_identity, write_dataset, write_wav


def test_synthetic_mouth_readout_tracks_ground_truth(synth_clip):
    m = measure_mouth_open(synth_clip["frames"])
    assert np.corrcoef(m, synth_clip["mouth_open"])[0, 1] > 0.7


def test_datasets_on_synthetic(tmp_path, tiny_cfg):
    write_dataset(tmp_path, identities=2, clips_per_identity=2, seconds=4, size=64)
    items = load_index(tmp_path)
    assert len(items) == 4
    b = RendererPairs(items, tiny_cfg, length=4)[0]
    assert b["source"].shape == (3, 64, 64) and b["pose_valid"] == 1 and b["mouth_box_valid"] == 1
    spec = ckpt.spec_for(tiny_cfg)
    for it in items:  # stand-in for extract_motion
        np.save(tmp_path / it["clip"] / "motion.npy", np.random.randn(it["num_frames"], spec.dim).astype(np.float32))
    norm = ckpt.build_normalizer(tiny_cfg).fit(torch.randn(100, spec.dim))
    mw = MotionWindows(items, tiny_cfg, norm, length=4)[0]
    an, a = tiny_cfg.animator, tiny_cfg.audio
    t = an.chunk * an.train_chunks
    assert mw["motion"].shape == (t, spec.dim)
    assert mw["audio"].shape[0] == (t + a.left_frames + a.right_frames) * 640 + 240
    assert mw["style"].shape == (an.style_frames, spec.dim) and mw["style_valid"].any()
    sw = SyncWindows(items, tiny_cfg, norm, length=4)[0]
    assert sw["neg_audio"].shape[0] == 6 and sw["motion"].shape == (tiny_cfg.sync.window, len(spec.expression_dims))


def test_preprocess_real_video_pipeline(tmp_path):
    """Encode a synthetic clip as an mp4 with audio, then run the real preprocessing pipeline on it."""
    rng = np.random.default_rng(5)
    c = make_clip(rng, random_identity(rng), 3.0, 256)
    write_wav(tmp_path / "a.wav", c["audio"])
    proc = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "256x256", "-r", "25", "-i", "-", "-i", str(tmp_path / "a.wav"),
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(tmp_path / "v.mp4")],
        stdin=subprocess.PIPE,
    )
    proc.communicate(c["frames"].tobytes())
    clips = process_video(str(tmp_path / "v.mp4"), str(tmp_path / "out"), "center", crop_size=128, min_face=64, min_sharpness=1.0)
    assert len(clips) == 1
    d = tmp_path / "out" / clips[0]["clip"]
    meta = json.loads((d / "meta.json").read_text())
    assert meta["num_frames"] == len(list((d / "frames").glob("*.jpg"))) >= 70
    assert (d / "audio.wav").stat().st_size > 16000 * 2 * 2
