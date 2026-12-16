#!/usr/bin/env bash
# Launch Fish Audio Realtime1-Mini full-duplex on NVIDIA 32 GB GPUs (RTX 5090, CUDA).
# Reuses or starts host audio.cpp (CUDA) on :8081 and runs ATD INT4 + Thinker EXL3 64K + fish_duplex in Docker.
set -euo pipefail

RECIPE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${IMAGE:-fish-duplex-cuda:latest}"
MODELS_DIR="${MODELS_DIR:-$HOME/models/fish-realtime1-mini}"
THINKER_SUB="${THINKER_SUB:-Fish-Realtime1-Mini-Thinker-EXL3-4bpw-HQ8}"
ATD_SUB="${ATD_SUB:-Fish-Realtime1-Mini-ATD-INT4-Sparse}"
AUDIOCPP_DIR="${AUDIOCPP_DIR:-$HOME/audio.cpp}"
AUDIOCPP_PORT="${AUDIOCPP_PORT:-8081}"
TTS_MODEL="${TTS_MODEL:-fish-s2-pro}"
THINKER_CACHE="${THINKER_CACHE:-65536}"
ATD_NO_GRAPHS="${ATD_NO_GRAPHS:-0}"
CONTAINER_NAME="${CONTAINER_NAME:-fish-duplex-cuda}"

if [ ! -d "$MODELS_DIR/$THINKER_SUB" ] || [ ! -f "$MODELS_DIR/$ATD_SUB/atd_int4_sparse.pt" ]; then
  echo "ERROR: Quantized models not found under $MODELS_DIR" >&2
  echo "Run: $RECIPE_DIR/download_models.sh" >&2
  exit 1
fi

docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true

# Reuse or start host audio.cpp (CUDA, S2-Pro Q4_K)
STARTED_AUDIOCPP=0
AUDIOCPP_PID=""
if curl -sf "http://127.0.0.1:${AUDIOCPP_PORT}/health" >/dev/null 2>&1; then
  echo "[cuda] Reusing running audio.cpp on :${AUDIOCPP_PORT}"
else
  if [ ! -x "$AUDIOCPP_DIR/audiocpp_server" ]; then
    echo "ERROR: audio.cpp not running on :${AUDIOCPP_PORT} and $AUDIOCPP_DIR/audiocpp_server not found." >&2
    echo "Build https://github.com/0xShug0/audio.cpp with CUDA support or set AUDIOCPP_DIR." >&2
    exit 1
  fi
  echo "[cuda] Starting audio.cpp (CUDA) from $AUDIOCPP_DIR..."
  (cd "$AUDIOCPP_DIR" && ./audiocpp_server --config server.json > /tmp/audiocpp_fish_duplex.log 2>&1) &
  AUDIOCPP_PID=$!
  STARTED_AUDIOCPP=1
  for _ in $(seq 1 30); do
    if curl -sf "http://127.0.0.1:${AUDIOCPP_PORT}/health" >/dev/null 2>&1; then break; fi
    sleep 1
  done
  curl -sf "http://127.0.0.1:${AUDIOCPP_PORT}/health" >/dev/null || { echo "audio.cpp failed to start"; exit 1; }
fi

cleanup() {
  docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  if [ "$STARTED_AUDIOCPP" = "1" ] && [ -n "$AUDIOCPP_PID" ]; then
    kill "$AUDIOCPP_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

docker run --rm --name "$CONTAINER_NAME" \
  --gpus all \
  --ipc host --shm-size 8g \
  --network host \
  -e PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True \
  -e THINKER_CACHE="$THINKER_CACHE" \
  -e ATD_NO_GRAPHS="$ATD_NO_GRAPHS" \
  -e THINKER_DIR="/models/$THINKER_SUB" \
  -e ATD_DIR="/models/$ATD_SUB" \
  -e TTS_URL="http://127.0.0.1:${AUDIOCPP_PORT}/v1" \
  -e TTS_MODEL="$TTS_MODEL" \
  -v "$MODELS_DIR":/models:ro \
  -v "$RECIPE_DIR":/opt/fish/recipe:ro \
  "$IMAGE" \
  /opt/fish/recipe/container_entrypoint.sh &
DOCKER_PID=$!
wait "$DOCKER_PID"
