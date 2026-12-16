import json

import numpy as np
import torch

from tmavatar import checkpoint as ckpt
from tmavatar.audio.features import LogMel
from tmavatar.data.datasets import MotionWindows, load_index
from tmavatar.data.synthetic import write_dataset
from tmavatar.eval import lagged_corr, motion_stats, psnr, ssim, sync_metrics
from tmavatar.eval.sync_filter import decide
from tmavatar.eval.sync_filter import main as sync_filter_main


def test_image_metrics():
    a = torch.rand(2, 3, 32, 32)
    assert ssim(a, a) > 0.999
    assert psnr(a, a) > 90
    b = (a + 0.1 * torch.randn_like(a)).clamp(0, 1)
    assert ssim(a, b) < 0.99 and 15 < psnr(a, b) < 30


def test_lagged_corr_finds_lag():
    rng = np.random.default_rng(0)
    x = np.convolve(rng.standard_normal(300), np.ones(5) / 5, mode="same")
    y = np.roll(x, 2)
    c, lag = lagged_corr(x, y, 4)
    assert lag == 2 and c > 0.95


def test_sync_metrics_shapes(tiny_cfg):
    torch.manual_seed(0)
    spec = ckpt.spec_for(tiny_cfg)
    expert = ckpt.build_sync(tiny_cfg).eval()
    norm = ckpt.build_normalizer(tiny_cfg).fit(torch.randn(200, spec.dim))
    t = 60
    audio = (np.random.default_rng(0).standard_normal(t * 640) * 0.1).astype(np.float32)
    res = sync_metrics(expert, LogMel(tiny_cfg.audio), norm, spec, audio, np.random.randn(t, spec.dim), max_shift=5)
    assert len(res["curve"]) == 11 and -5 <= res["offset"] <= 5 and res["confidence"] >= 0
    st = motion_stats(np.random.randn(t, spec.dim), spec)
    assert set(st) >= {"pose_std_deg", "expr_speed", "jerk"}


def test_decide():
    assert decide(None, 3, 0.05, 0.2) == (False, 0, "no_motion")
    assert decide({"speech": 0.0, "offset": 9, "confidence": 0.0}, 3, 0.05, 0.2)[0]
    assert decide({"speech": 0.8, "offset": 1, "confidence": 0.3}, 3, 0.05, 0.2) == (True, 1, "ok")
    assert decide({"speech": 0.8, "offset": 7, "confidence": 0.3}, 3, 0.05, 0.2) == (False, 0, "offset")
    assert decide({"speech": 0.8, "offset": 0, "confidence": 0.01}, 3, 0.05, 0.2) == (False, 0, "low_confidence")


def test_sync_filter_and_offset(tmp_path, tiny_cfg):
    root = tmp_path / "data"
    write_dataset(root, identities=2, clips_per_identity=1, seconds=4, size=32)
    spec = ckpt.spec_for(tiny_cfg)
    items = load_index(root)
    for it in items:
        np.save(root / it["clip"] / "motion.npy", np.random.randn(it["num_frames"], spec.dim).astype(np.float32))
    norm = ckpt.build_normalizer(tiny_cfg).fit(torch.randn(200, spec.dim))
    ckpt.save(tmp_path / "sync.pt", tiny_cfg, sync=ckpt.build_sync(tiny_cfg), normalizer=norm)

    # everything passes with permissive thresholds; then force a correction on one clip and a drop on the other
    sync_filter_main(["--sync", str(tmp_path / "sync.pt"), "--data", str(root), "--min-confidence", "0", "--max-offset", "99", "--device", "cpu"])
    assert (root / "index.unfiltered.json").exists()
    idx = json.loads((root / "index.json").read_text())
    assert all("sync" in it for it in idx)
    idx[0]["av_offset"], idx[1]["keep"] = 2, False
    (root / "index.json").write_text(json.dumps(idx))
    kept = load_index(root)
    assert [it["clip"] for it in kept] == [idx[0]["clip"]]

    # the dataset reads audio av_offset frames later
    ds = MotionWindows(kept, tiny_cfg, norm, length=4)
    from tmavatar.data.datasets import clip_dir, read_wav

    audio = read_wav(clip_dir(kept[0]) / "audio.wav")
    seg_shifted = ds._audio_segment(audio, 10, 20, __import__("random").Random(0), shift=2 * 640)
    seg_plain = ds._audio_segment(audio, 12, 22, __import__("random").Random(0))
    assert torch.allclose(seg_shifted, seg_plain)
