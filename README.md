# Parley Voice Agent

Parley is a local full-duplex voice agent and chat app built around Fish Audio Realtime1-Mini and Fish Audio S2-Pro. All three models run at the same time on a single 32 GB GPU with no cloud APIs.

It has been tested on an AMD Radeon AI PRO R9700 (ROCm + Vulkan) and an NVIDIA RTX 5090 (CUDA).

![Parley full-duplex call running on an AMD Radeon AI PRO R9700 alongside btop](assets/hero.png)

Watch the 1080p60 demo clip in the [v0.1.0 release assets](https://github.com/abhinand5/parley-voice-agent/releases/tag/v0.1.0). In the clip, the agent searches live AI news, handles a mid-sentence barge-in (196 ms response latency) to read live R9700 GPU telemetry from sysfs, calculates 24/7 home power cost ($18/month) against renting a cloud RTX 4090 ($1,080/month), and renders the result as an interactive dark-mode SVG chart.

![Locally generated home vs cloud GPU cost chart rendered by Parley](assets/dashboard.png)

## What is in the repo

The repo has two parts:

1. A React web UI and a zero-dependency Node 24 bridge server (`src/` and `server/`). The bridge serves the UI, proxies the OpenAI Realtime WebSocket and chat endpoints, manages local persistent memory in SQLite (`node:sqlite` + FTS5), and exposes local tools for GPU telemetry, Python execution, instant SVG charts, weather, and optional MCP web search.
2. The full-duplex inference stack (`duplex/`). It runs the quantized Thinker (ExLlamaV3), the quantized semantic turn detector (ATD with a custom Triton W4A16 kernel), and the `fish_duplex` WebSocket orchestrator talking to host `audio.cpp` for streaming S2-Pro TTS.

## Quantized models (32 GB single GPU)

All three checkpoints are published in the [Fish Audio Realtime1-Mini 32GB Full-Duplex collection](https://huggingface.co/collections/abhinand/fish-audio-realtime1-mini-32gb-full-duplex-6b21175e6ed2a6141d6a768a):

| Component | Hugging Face repo | Format | Disk | Live VRAM |
| --- | --- | --- | --- | --- |
| Thinker (35B-A3B) | [abhinand/Fish-Realtime1-Mini-Thinker-EXL3-4bpw-HQ8](https://huggingface.co/abhinand/Fish-Realtime1-Mini-Thinker-EXL3-4bpw-HQ8) | EXL3 4bpw MoE + 8bpw attn/DeltaNet/head + BF16 audio encoder | 19.6 GiB | ~20.5 GiB (64K KV) |
| Turn detector (4.6B) | [abhinand/Fish-Realtime1-Mini-ATD-INT4-Sparse](https://huggingface.co/abhinand/Fish-Realtime1-Mini-ATD-INT4-Sparse) | Pure-PyTorch INT4 W4A16 + pruned 19-row vocab | 2.9 GiB | ~4.4 GiB |
| TTS (4.6B) | [abhinand/Fish-Audio-S2-Pro-Q4_K-GGUF-audiocpp](https://huggingface.co/abhinand/Fish-Audio-S2-Pro-Q4_K-GGUF-audiocpp) | audio.cpp Q4_K Slow-AR + BF16 Fast-AR and DAC codec | 4.7 GiB | ~5.3 GiB |

Total live VRAM with all three models loaded, 64K Thinker context, and HIP/CUDA graphs enabled is around 30.2 to 31.0 GiB on a 32 GB card.

## Measured performance

On an AMD Radeon AI PRO R9700 (32 GB) paired with a Ryzen 7 9800X3D, with all three models resident on GPU and 64K context:

- ATD tick latency: 32.1 ms median per 320 ms audio chunk (10x real-time) using the fused Triton W4A16 kernel and HIP graphs.
- Thinker throughput during an active call: ~110 tokens/s (132 tokens/s idle).
- Warm turn-commit to first audio: 100 to 200 ms.

On an NVIDIA RTX 5090 (32 GB, CUDA 12.8):

- S2-Pro Q4_K streaming TTS: 46 to 65 ms time to first audio, 0.30 RTF (3.3x real-time).
- ATD parity against BF16: 107/107 (100%) decoded turn decisions on Fish's multi-turn test clip.
- Thinker KL divergence against BF16: 0.1649 nats on tool dialogue (91.58% top-1) and 0.0331 nats on technical/code prompts (91.09% top-1).

## Requirements

- Linux with Docker and a 32 GB GPU (AMD Radeon AI PRO R9700 with ROCm, or NVIDIA RTX 5090 with CUDA 12.8 and NVIDIA Container Toolkit)
- Node.js 24 or newer (uses the built-in `node:sqlite` module)
- Python 3 on the host (for the local `run_python` tool; Pillow is optional for PNG generation)
- `hf` CLI (`pip install huggingface_hub`) to download the model weights
- [0xShug0/audio.cpp](https://github.com/0xShug0/audio.cpp) built with Vulkan (AMD) or CUDA (NVIDIA) for S2-Pro streaming TTS

## Setup

### 1. Clone and build Parley

```bash
git clone https://github.com/abhinand5/parley-voice-agent.git
cd parley-voice-agent
npm install
npm run build
```

### 2. Download the quantized models

This fetches all three checkpoints (~27.2 GiB total) into `~/models/fish-realtime1-mini`. Pass `--slow` if you do not want to saturate your connection.

```bash
./duplex/download_models.sh
```

### 3. Set up audio.cpp for S2-Pro TTS

Build [audio.cpp](https://github.com/0xShug0/audio.cpp) on your host with Vulkan (for AMD) or CUDA (for NVIDIA), copy `duplex/s2pro/agent.wav` into its `voices/` folder, and create a `server.json` using `duplex/s2pro/server.example.json` as a template.

On AMD R9700, set `"backend": "vulkan"`. On NVIDIA RTX 5090, set `"backend": "cuda"`. Point `"path"` to `~/models/fish-realtime1-mini/Fish-Audio-S2-Pro-Q4_K-GGUF-audiocpp/fish-audio-s2-pro-q4_k.gguf`.

### 4. Build the full-duplex container

#### AMD Radeon AI PRO R9700 (ROCm + Vulkan)

```bash
docker build -f duplex/Dockerfile.r9700 -t fish-duplex-r9700:latest duplex
```

If you already have a local ROCm PyTorch image for `gfx1201`, pass `--build-arg BASE_IMAGE=your-image:tag` to skip downloading a new base image.

Launch the stack:

```bash
AUDIOCPP_DIR=~/audio.cpp ./duplex/launch_r9700.sh
```

#### NVIDIA RTX 5090 (CUDA 12.8)

```bash
docker build -f duplex/Dockerfile.cuda -t fish-duplex-cuda:latest duplex
```

Launch the stack:

```bash
AUDIOCPP_DIR=~/audio.cpp ./duplex/launch_nvidia.sh
```

Both launch scripts check for `audio.cpp` on port 8081, start ATD (`:9300`), Thinker EXL3 (`:8000`), and `fish_duplex` (`:8795`), and run a silent headless kernel warmup so the first spoken turn is fast. Startup takes about 30 to 45 seconds.

If you have less VRAM headroom or want to leave room for another GPU app, set `THINKER_CACHE=32768` or `EXL3_MOE_CPU_OFFLOAD=2` (AMD ROCm) before launching.

### 5. Start Parley

```bash
npm start
```

Open `http://127.0.0.1:5180`. Switch to Full-Duplex mode in the voice overlay and start talking. You can interrupt the model mid-sentence at any time.

## Features in the UI

- Chats and Personas are separated in the sidebar. Personas can have their own system prompt, cloned S2-Pro voice, and isolated or shared SQLite memory with automatic post-call consolidation.
- Built-in local toolkit (`Scripts` toggle) includes live GPU and system telemetry (`get_system_stats`, works on both AMD sysfs and `nvidia-smi`), local Python execution (`run_python`), instant dark-mode SVG chart rendering (`render_chart`), Open-Meteo weather forecasts (`get_weather`), clock (`get_current_time`), and workspace file links served under `/api/workspace/`.
- Optional local MCP integration (`Web` toggle) for SearXNG and Firecrawl if you configure `data/mcp.json`.
- Works in standard text chat against the same local Thinker endpoint (`http://127.0.0.1:8000`) or any other OpenAI-compatible local server.

## Notes on audio setup

Use wired headphones, or use Bluetooth headphones for output only with a separate wired/USB microphone. Speakers bleed TTS output into the microphone and trigger false barge-ins, and Bluetooth headset mics drop PipeWire into 8 kHz mono HFP mode.

## License

The Parley UI, Node bridge, and duplex launch/server scripts are MIT licensed (see `LICENSE`).

The quantized models follow Fish Audio's original licenses:
- Fish Realtime1-Mini Thinker and ATD: Fish Audio Community License 1.1 (Built with Fish Audio)
- Fish Audio S2-Pro: Fish Audio Research License
