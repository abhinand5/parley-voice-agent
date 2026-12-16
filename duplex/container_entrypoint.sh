#!/usr/bin/env bash
set -euo pipefail

RECIPE_DIR="${RECIPE_DIR:-/opt/fish/recipe}"
FISH_REALTIME_DIR="${FISH_REALTIME_DIR:-/opt/fish/fish-realtime/realtime}"
THINKER_DIR="${THINKER_DIR:-/models/Fish-Realtime1-Mini-Thinker-EXL3-4bpw-HQ8}"
ATD_DIR="${ATD_DIR:-/models/Fish-Realtime1-Mini-ATD-INT4-Sparse}"
ATD_LOAD_QUANT="${ATD_LOAD_QUANT:-$ATD_DIR/atd_int4_sparse.pt}"
ATD_QUANT="${ATD_QUANT:-int4}"
ATD_MAX_SESSIONS="${ATD_MAX_SESSIONS:-2}"
ATD_NO_GRAPHS="${ATD_NO_GRAPHS:-0}"
THINKER_CACHE="${THINKER_CACHE:-65536}"
THINKER_MAX_BATCH="${THINKER_MAX_BATCH:-2}"
TTS_URL="${TTS_URL:-http://127.0.0.1:8081/v1}"
TTS_MODEL="${TTS_MODEL:-fish-s2-pro}"
DUPLEX_HOST="${DUPLEX_HOST:-127.0.0.1}"
DUPLEX_PORT="${DUPLEX_PORT:-8795}"
LOG_DIR="${LOG_DIR:-/tmp/fish_duplex_logs}"

mkdir -p "$LOG_DIR"
export PYTHONPATH="/opt/fish/exllamav3:${FISH_REALTIME_DIR}:${RECIPE_DIR}:${PYTHONPATH:-}"
export PYTORCH_HIP_ALLOC_CONF="${PYTORCH_HIP_ALLOC_CONF:-expandable_segments:True}"

PIDS=()
cleanup() {
  echo "[fish-duplex] Shutting down services..."
  for pid in "${PIDS[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

wait_health() {
  local name="$1" url="$2" timeout="${3:-180}"
  echo "[fish-duplex] Waiting for $name ($url)..."
  for ((i=0; i<timeout; i++)); do
    if curl -sf "$url" >/dev/null 2>&1; then
      echo "[fish-duplex] $name READY"
      return 0
    fi
    sleep 1
  done
  echo "[fish-duplex] ERROR: $name did not become healthy in ${timeout}s" >&2
  return 1
}

# Verify TTS host server is reachable before consuming VRAM
wait_health "S2-Pro TTS (host audio.cpp)" "${TTS_URL%/v1}/health" 30

# 1. Start ATD INT4-Sparse (:9300)
ATD_ARGS=(--fish-realtime-dir "$FISH_REALTIME_DIR" --model "$ATD_DIR" --port 9300 --max-sessions "$ATD_MAX_SESSIONS" --quant "$ATD_QUANT")
if [ -f "$ATD_LOAD_QUANT" ]; then ATD_ARGS+=(--load-quant "$ATD_LOAD_QUANT"); fi
if [ "$ATD_NO_GRAPHS" = "1" ]; then ATD_ARGS+=(--no-graphs); fi
python3 "$RECIPE_DIR/atd_quant_server.py" "${ATD_ARGS[@]}" > "$LOG_DIR/atd.log" 2>&1 &
PIDS+=($!)
wait_health "ATD ($ATD_QUANT)" "http://127.0.0.1:9300/health" 120

# 2. Start Thinker EXL3 4bpw-HQ8 (:8000)
python3 "$RECIPE_DIR/thinker_exl3_server.py" \
  --model-dir "$THINKER_DIR" \
  --audio-code-dir "$RECIPE_DIR/fish_audio_encoder" \
  --port 8000 \
  --cache-tokens "$THINKER_CACHE" \
  --max-batch-size "$THINKER_MAX_BATCH" \
  > "$LOG_DIR/thinker.log" 2>&1 &
PIDS+=($!)
wait_health "Thinker (EXL3 4bpw-HQ8)" "http://127.0.0.1:8000/health" 240

# 3. Start fish_duplex orchestrator (ws://127.0.0.1:8795/v1/realtime)
python3 "$RECIPE_DIR/fish_duplex_runner.py" \
  --fish-realtime-dir "$FISH_REALTIME_DIR" \
  --host "$DUPLEX_HOST" \
  --port "$DUPLEX_PORT" \
  --max-sessions "$ATD_MAX_SESSIONS" \
  --atd-url ws://127.0.0.1:9300/v1/atd/session \
  --thinker-url http://127.0.0.1:8000/v1 \
  --tts-url "$TTS_URL" \
  --tts-model "$TTS_MODEL" \
  > "$LOG_DIR/duplex.log" 2>&1 &
PIDS+=($!)
wait_health "fish_duplex" "http://127.0.0.1:${DUPLEX_PORT}/health" 30

# 4. Headless ROCm/Vulkan JIT warmup (eliminates cold first-turn kernel compile stall; zero audio playback)
if [ "${SKIP_WARMUP:-0}" != "1" ]; then
  echo "[fish-duplex] Warming up ATD + Thinker + S2-Pro kernels (headless)..."
  python3 - "$TTS_URL" "$TTS_MODEL" << 'WARM_EOF' || true
import asyncio, base64, io, json, sys, urllib.request, wave, aiohttp
tts_url, tts_model = sys.argv[1].rstrip("/"), sys.argv[2]

async def warm_atd():
    chunk = bytes(int(16000 * 0.32) * 2)
    async with aiohttp.ClientSession() as http:
        async with http.ws_connect("ws://127.0.0.1:9300/v1/atd/session?sr=16000", timeout=30) as ws:
            # Send 4 x 320ms chunks upfront so ATD mel/encoder lookahead flushes at least 1 tick
            for _ in range(4):
                await ws.send_bytes(chunk)
            async with asyncio.timeout(20):
                while True:
                    m = await ws.receive()
                    if m.type != aiohttp.WSMsgType.TEXT:
                        break
                    if json.loads(m.data).get("type") == "tick":
                        break
            await ws.close()

asyncio.run(warm_atd())
# Warm both Thinker's 32-layer BF16 audio encoder and EXL3 backbone with a 1s silent WAV
buf = io.BytesIO()
with wave.open(buf, "wb") as wf:
    wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(16000); wf.writeframes(bytes(16000 * 2))
wav_b64 = base64.b64encode(buf.getvalue()).decode("ascii")
req = urllib.request.Request(
    "http://127.0.0.1:8000/v1/chat/completions",
    data=json.dumps({
        "model": "fishaudio/realtime1-mini-thinker",
        "messages": [{"role": "user", "content": [{"type": "input_audio", "input_audio": {"data": wav_b64, "format": "wav"}}]}],
        "max_tokens": 4,
        "chat_template_kwargs": {"enable_thinking": True},
    }).encode(),
    headers={"Content-Type": "application/json"},
    method="POST",
)
urllib.request.urlopen(req, timeout=60).read()
req2 = urllib.request.Request(
    f"{tts_url}/audio/speech",
    data=json.dumps({"model": tts_model, "input": "Hi.", "response_format": "pcm", "stream": True}).encode(),
    headers={"Content-Type": "application/json", "Accept": "text/event-stream"},
    method="POST",
)
urllib.request.urlopen(req2, timeout=60).read()
print("[fish-duplex] Warmup complete!", flush=True)
WARM_EOF
fi

echo "================================================================"
echo "  Fish Realtime1-Mini Full-Duplex READY (R9700 ROCm + Vulkan)"
echo "  Realtime WS : ws://${DUPLEX_HOST}:${DUPLEX_PORT}/v1/realtime"
echo "  Thinker API : http://127.0.0.1:8000/v1/chat/completions"
echo "  ATD WS      : ws://127.0.0.1:9300/v1/atd/session"
echo "  S2-Pro TTS  : ${TTS_URL}/audio/speech (model=${TTS_MODEL})"
echo "  Logs        : ${LOG_DIR}/"
echo "================================================================"
wait
