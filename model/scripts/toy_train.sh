#!/usr/bin/env bash
# End-to-end toy run on synthetic data, CPU only (about an hour on 4 cores).
# It is NOT a quality run. It proves every stage learns and that the runtime plays the result back in sync:
#   synthetic clips -> Stage A renderer -> motion extraction -> sync expert -> Stage B animator.
# Then: python scripts/toy_eval.py runs/toy   (renders held-out identities from new audio via the live runtime)
set -euo pipefail
OUT=${1:-runs/toy}
PY=${PYTHON:-python}
mkdir -p "$OUT"

if [ ! -f "$OUT/data/index.json" ]; then
  echo "== synthetic data"
  $PY -c "from tmavatar.data.synthetic import write_dataset as w; w('$OUT/data', identities=48, clips_per_identity=2, seconds=10, size=64, seed=0); w('$OUT/test', identities=6, clips_per_identity=1, seconds=8, size=64, seed=999)"
fi

if [ ! -f "$OUT/renderer/renderer.pt" ] || [ "${RESUME_RENDERER:-0}" = 1 ]; then
  echo "== stage A: renderer"
  $PY -m tmavatar.train.train_renderer --config configs/tiny.yaml --data "$OUT/data" --out "$OUT/renderer" \
    --steps "${RENDERER_STEPS:-3000}" --batch 8 --workers 1 --lr 3e-4 --warmup 200 --gan-start 1500 --perceptual none \
    --disc-base 32 --log-every 50 --sample-every 500 --ckpt-every 500 --weights mouth=4,gan=0.1
fi

echo "== motion extraction"
$PY -m tmavatar.train.extract_motion --renderer "$OUT/renderer/renderer.pt" --data "$OUT/data" --out "$OUT/motion" --device cpu --overwrite

echo "== stage B0: sync expert"
$PY -m tmavatar.train.train_sync --normalizer "$OUT/motion/normalizer.pt" --data "$OUT/data" --out "$OUT/sync" \
  --steps "${SYNC_STEPS:-2000}" --batch 64 --workers 1 --lr 1e-3 --log-every 100 --ckpt-every 1000

echo "== stage B: animator"
$PY -m tmavatar.train.train_animator --normalizer "$OUT/motion/normalizer.pt" --sync "$OUT/sync/sync.pt" --data "$OUT/data" \
  --out "$OUT/animator" --steps "${ANIMATOR_STEPS:-4000}" --batch 16 --workers 1 --lr 5e-4 --warmup 200 --ema 0.999 \
  --log-every 100 --ckpt-every 1000
echo "done: $OUT"
