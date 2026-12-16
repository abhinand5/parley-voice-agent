# Full-duplex inference stack (`duplex/`)

This directory contains the server scripts, Dockerfiles, and quantization config needed to run Fish Audio Realtime1-Mini (Thinker + ATD) and Fish Audio S2-Pro on one 32 GB GPU.

## Services and ports

`container_entrypoint.sh` starts three local services inside the container and connects them to host `audio.cpp`:

- `127.0.0.1:8081`: Host `audio.cpp` running Fish Audio S2-Pro Q4_K (Vulkan on AMD, CUDA on NVIDIA).
- `127.0.0.1:9300`: `atd_quant_server.py` running `Fish-Realtime1-Mini-ATD-INT4-Sparse` with a fused Triton W4A16 matmul kernel and HIP/CUDA graphs.
- `127.0.0.1:8000`: `thinker_exl3_server.py` running `Fish-Realtime1-Mini-Thinker-EXL3-4bpw-HQ8` on ExLlamaV3 v1.7.4 with a resident BF16 `FishCausalAudioEncoder`, SHA-256 audio embedding cache, 64K KV cache, and automatic context compaction.
- `127.0.0.1:8795`: `fish_duplex_runner.py` exposing an OpenAI Realtime WebSocket (`ws://127.0.0.1:8795/v1/realtime`) with SSE PCM streaming to `audio.cpp`, progress heartbeats during long tool calls, and TTS unit normalization.

## Environment variables

Common overrides for `launch_r9700.sh` and `launch_nvidia.sh`:

- `MODELS_DIR`: Directory containing the downloaded HF repos (default `~/models/fish-realtime1-mini`).
- `AUDIOCPP_DIR`: Path to your compiled `audio.cpp` directory (default `~/audio.cpp`).
- `AUDIOCPP_PORT`: Port for `audio.cpp` (default `8081`).
- `THINKER_CACHE`: Thinker KV cache length in tokens (default `65536`; drop to `32768` or `16384` if you need extra free VRAM).
- `ATD_NO_GRAPHS`: Set to `1` to disable HIP/CUDA graph capture in ATD if a driver update causes issues (default `0`).
- `EXL3_MOE_CPU_OFFLOAD`: AMD R9700 only. Number of MoE layers to keep on CPU (default `0`, all layers on GPU).
- `SKIP_WARMUP`: Set to `1` to skip the silent headless kernel warmup on startup.

## Reproducing the Thinker EXL3 quantization

`thinker_exl3_4bpw_hq8.yaml` is the exact mixed-precision config used with `exllamav3 v1.7.4` (`convert.py --moe_affinity_eps 0.01 --out_scales auto`) to keep routed MoE experts at 4 bpw while preserving attention, Gated DeltaNet, shared experts, and `lm_head` at 8 bpw and the audio encoder in BF16.

## Headless end-to-end test

Once the stack is running on `:8795`, you can verify end-to-end audio turn detection, Thinker generation, and S2-Pro synthesis without a browser:

```bash
python3 duplex/test_e2e_duplex.py
```
