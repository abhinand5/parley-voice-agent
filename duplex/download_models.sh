#!/usr/bin/env bash
# Download all three quantized models for the 32 GB single-GPU full-duplex stack.
# Usage:
#   ./duplex/download_models.sh              # full speed into ~/models/fish-realtime1-mini
#   ./duplex/download_models.sh --slow       # 1 worker to avoid saturating home Wi-Fi
#   MODELS_DIR=/data/models ./duplex/download_models.sh
set -euo pipefail

MODELS_DIR="${MODELS_DIR:-$HOME/models/fish-realtime1-mini}"
WORKERS=8
if [ "${1:-}" = "--slow" ]; then
  WORKERS=1
  export HF_XET_NUM_CONCURRENT_RANGE_GETS=1
fi
mkdir -p "$MODELS_DIR"

echo "1/3 Downloading ATD INT4-Sparse (~2.9 GiB)..."
hf download abhinand/Fish-Realtime1-Mini-ATD-INT4-Sparse \
  --local-dir "$MODELS_DIR/Fish-Realtime1-Mini-ATD-INT4-Sparse" \
  --max-workers "$WORKERS"

echo "2/3 Downloading Thinker EXL3 4bpw-HQ8 (~19.6 GiB)..."
hf download abhinand/Fish-Realtime1-Mini-Thinker-EXL3-4bpw-HQ8 \
  --local-dir "$MODELS_DIR/Fish-Realtime1-Mini-Thinker-EXL3-4bpw-HQ8" \
  --max-workers "$WORKERS"

echo "3/3 Downloading Fish Audio S2-Pro Q4_K GGUF (~4.7 GiB)..."
hf download abhinand/Fish-Audio-S2-Pro-Q4_K-GGUF-audiocpp \
  --local-dir "$MODELS_DIR/Fish-Audio-S2-Pro-Q4_K-GGUF-audiocpp" \
  --max-workers "$WORKERS"

echo "Done. Disk usage:"
du -sh "$MODELS_DIR"/*
