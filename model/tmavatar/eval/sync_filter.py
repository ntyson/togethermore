"""Clean a processed dataset with the trained lip-sync expert.

Run after extract_motion and train_sync. For every clip: find the audio/video offset and the sync confidence on speech
windows, then rewrite the dataset's index.json so that

* clips whose offset is small but non-zero keep training with corrected audio (``av_offset``, frames),
* clips that are badly out of sync, dubbed, voice-over, or have someone else talking are marked ``keep: false``
  (load_index skips them; they stay listed so the report can be audited).

    python -m tmavatar.eval.sync_filter --sync runs/sync/sync.pt --data /datasets/vox2_clips --max-offset 3 --min-confidence 0.05

The first run writes index.unfiltered.json next to index.json as a backup; later runs read that backup, so thresholds
can be changed and the filter re-run. Then (recommended) retrain the sync expert and the animator on the filtered data.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import torch
from tqdm import tqdm

from .. import checkpoint as ckpt
from ..audio.features import LogMel
from ..config import ModelConfig
from ..data.datasets import clip_dir, read_wav, speech_mask
from .metrics import sync_metrics


def _items(root: Path) -> list[dict]:
    backup = root / "index.unfiltered.json"
    path = backup if backup.exists() else root / "index.json"
    if path.exists():
        return json.loads(path.read_text())
    items = []
    for meta in sorted(root.glob("*/meta.json")):
        m = json.loads(meta.read_text())
        items.append({"clip": meta.parent.name, "num_frames": m["num_frames"], "identity": m.get("identity", meta.parent.name)})
    return items


def decide(res: dict | None, max_offset: int, min_confidence: float, min_speech: float) -> tuple[bool, int, str]:
    """(keep, av_offset, reason) for one clip's sync result."""
    if res is None:
        return False, 0, "no_motion"
    if res["speech"] < min_speech:
        return True, 0, "little_speech"  # nothing to judge; keep (idle/listening data is useful)
    if res["confidence"] < min_confidence:
        return False, 0, "low_confidence"
    if abs(res["offset"]) > max_offset:
        return False, 0, "offset"
    return True, int(res["offset"]), "ok"


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--sync", required=True, help="sync.pt from train_sync (carries config + normaliser)")
    ap.add_argument("--data", nargs="+", required=True)
    ap.add_argument("--max-offset", type=int, default=3, help="largest offset (frames) that is corrected instead of dropped")
    ap.add_argument("--min-confidence", type=float, default=0.05)
    ap.add_argument("--min-speech", type=float, default=0.2, help="fraction of speech frames below which a clip is not judged")
    ap.add_argument("--search", type=int, default=12, help="offsets searched: [-search, search] frames")
    ap.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)

    raw = ckpt.load_raw(args.sync)
    cfg = ModelConfig.from_dict(raw["config"])
    expert = ckpt.build_sync(cfg, raw["sync"]).to(args.device).eval()
    norm = ckpt.build_normalizer(cfg, raw["normalizer"])
    spec = ckpt.spec_for(cfg)
    logmel = LogMel(cfg.audio)

    for root in map(Path, args.data):
        items = _items(root)
        report, counts = [], {}
        for it in tqdm(items, desc=root.name):
            d = root / it["clip"]
            res = None
            if (d / "motion.npy").exists():
                motion = np.load(d / "motion.npy")
                audio = read_wav(d / "audio.wav")
                t = min(len(motion), it["num_frames"])
                res = sync_metrics(expert, logmel, norm, spec, audio, motion[:t], args.search)
                res["speech"] = float(speech_mask(audio, t).mean())
            keep, off, why = decide(res, args.max_offset, args.min_confidence, args.min_speech)
            counts[why] = counts.get(why, 0) + 1
            it = {k: v for k, v in it.items() if k not in ("keep", "av_offset", "sync")}
            it["keep"] = keep
            if off:
                it["av_offset"] = off
            if res is not None:
                it["sync"] = {"offset": res["offset"], "confidence": round(res["confidence"], 4), "speech": round(res["speech"], 3)}
            report.append(it)
        kept = sum(it["keep"] for it in report)
        print(f"{root}: kept {kept}/{len(report)} clips {counts}")
        if args.dry_run:
            continue
        backup = root / "index.unfiltered.json"
        if not backup.exists():
            src = root / "index.json"
            backup.write_text(src.read_text() if src.exists() else json.dumps(_items(root)))
        (root / "index.json").write_text(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
