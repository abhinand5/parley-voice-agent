#!/usr/bin/env python3
"""OpenAI-compatible streaming /v1/chat/completions server for Fish Realtime1-Mini-Thinker (EXL3).

Works identically on NVIDIA CUDA (RTX 5090) and AMD ROCm (Radeon AI PRO R9700, gfx1201)
using upstream turboderp-org/exllamav3 v1.7.4+ and the pure-PyTorch FishCausalAudioEncoder.
Supports multi-turn input_audio WAV parts, SHA-256 LRU audio embedding caching (for 100%
ExLlamaV3 prefix-cache hits across turns), tools, thinking toggle, and barge-in cancellation.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import faulthandler
import hashlib
import io
import json
import logging
import os
import signal
import sys
import time
import uuid
import wave
from collections import OrderedDict
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import soxr
import torch
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from jinja2 import Environment
from safetensors import safe_open

log = logging.getLogger("thinker_exl3")


def decode_audio_b64(data_str: str, fmt: str = "wav") -> np.ndarray:
    """Decode base64 WAV (or data URI) to 16 kHz mono float32 PCM in [-1, 1]."""
    if data_str.startswith("data:"):
        _, data_str = data_str.split(",", 1)
    raw = base64.b64decode(data_str)
    with wave.open(io.BytesIO(raw), "rb") as wf:
        ch = wf.getnchannels()
        sw = wf.getsampwidth()
        sr = wf.getframerate()
        frames = wf.readframes(wf.getnframes())
    if sw == 2:
        pcm = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
    elif sw == 4:
        pcm = np.frombuffer(frames, dtype="<i4").astype(np.float32) / 2147483648.0
    else:
        raise ValueError(f"Unsupported WAV sample width: {sw}")
    if ch > 1:
        pcm = pcm.reshape(-1, ch).mean(axis=1)
    if sr != 16000:
        pcm = soxr.resample(pcm, sr, 16000, quality="HQ").astype(np.float32)
    return pcm


class FishAudioTower:
    """Resident BF16 FishCausalAudioEncoder with SHA-256 LRU MMEmbedding cache."""

    def __init__(self, model_dir: Path, audio_code_dir: Path, device: str = "cuda:0", max_cache: int = 128):
        sys.path.insert(0, str(audio_code_dir.parent))
        pkg = audio_code_dir.name
        import importlib
        FishCausalAudioEncoder = importlib.import_module(f"{pkg}.audio_encoder").FishCausalAudioEncoder
        FishAudioFeatureExtractor = importlib.import_module(f"{pkg}.audio_frontend").FishAudioFeatureExtractor

        fish_cfg = json.loads((model_dir / "fish_config.json").read_text())
        self.fish_cfg = fish_cfg
        self.device = torch.device(device)
        self.frontend = FishAudioFeatureExtractor.from_frontend_dict(fish_cfg["fish_audio_frontend"])

        # Load untouched BF16 audio_encoder weights from audio_encoder.safetensors or index shards
        weights = {}
        standalone = model_dir / "audio_encoder.safetensors"
        if standalone.is_file():
            with safe_open(str(standalone), framework="pt", device="cpu") as sf:
                for k in sf.keys():
                    weights[k.removeprefix("audio_encoder.")] = sf.get_tensor(k)
        else:
            idx = json.loads((model_dir / "model.safetensors.index.json").read_text())["weight_map"]
            for fn in sorted({f for k, f in idx.items() if k.startswith("audio_encoder.")}):
                with safe_open(str(model_dir / fn), framework="pt", device="cpu") as sf:
                    for k in sf.keys():
                        if k.startswith("audio_encoder."):
                            weights[k.removeprefix("audio_encoder.")] = sf.get_tensor(k)

        enc_settings = SimpleNamespace(**fish_cfg["audio_encoder_config"])
        self.encoder = FishCausalAudioEncoder(enc_settings)
        self.encoder.load_state_dict(weights, strict=True)
        self.encoder.eval().to(device=self.device, dtype=torch.bfloat16)
        self.cache: OrderedDict[str, Any] = OrderedDict()
        self.max_cache = max_cache
        self._lock = asyncio.Lock()
        log.info("Loaded BF16 FishCausalAudioEncoder (%d tensors) on %s", len(weights), device)

    @torch.inference_mode()
    def encode_wav_b64(self, data_str: str, fmt: str = "wav"):
        from exllamav3 import MMEmbedding

        key = hashlib.sha256(data_str.encode("ascii", errors="ignore")).hexdigest()
        cached = self.cache.get(key)
        if cached is not None:
            self.cache.move_to_end(key)
            return cached

        pcm = decode_audio_b64(data_str, fmt)
        feats = self.frontend.extract(pcm)
        rows = self.encoder(feats, torch.tensor([feats.shape[-1]]))

        if rows.ndim == 3:
            rows = rows.squeeze(0)
        rows = rows.to(dtype=torch.half).cpu()
        alias = f"<|fish_aud_{key[:12]}|>"
        slots = torch.full((1, rows.shape[0]), -1, dtype=torch.long)
        mm = MMEmbedding(embeddings=rows, token_string=slots, text_alias=alias)

        self.cache[key] = mm
        while len(self.cache) > self.max_cache:
            self.cache.popitem(last=False)
        return mm


class ThinkerEngine:
    def __init__(
        self,
        model_dir: Path,
        audio_code_dir: Path,
        cache_tokens: int = 16384,
        max_batch_size: int = 2,
        device: str = "cuda:0",
        gpu_split: str | None = None,
    ):
        from exllamav3 import AsyncGenerator, Cache, Config, Model, Tokenizer

        self.model_dir = model_dir
        self.model_name = "fishaudio/realtime1-mini-thinker"
        self.audio = FishAudioTower(model_dir, audio_code_dir, device=device)
        self.eos_id = int(self.audio.fish_cfg.get("eos_token_id", 248046))

        cfg = Config.from_directory(str(model_dir))
        self.model = Model.from_config(cfg)
        self.cache_tokens = cache_tokens
        self.cache = Cache(self.model, max_num_tokens=cache_tokens, max_batch_size=max_batch_size)
        load_kwargs: dict[str, Any] = {"progressbar": False}
        if gpu_split:
            # Optional explicit VRAM cap/split (e.g. "18.5" or "18,14")
            load_kwargs["split"] = [float(x) for x in gpu_split.split(",")]
        self.model.load(**load_kwargs)
        self.tokenizer = Tokenizer.from_config(cfg)
        self.max_batch_size = max_batch_size
        self.generator = None

        # Load Jinja chat template from checkpoint
        tpl_path = model_dir / "chat_template.jinja"
        env = Environment(autoescape=False)
        env.filters["tojson"] = lambda v: json.dumps(v, ensure_ascii=False)
        env.globals["raise_exception"] = lambda msg: (_ for _ in ()).throw(ValueError(msg))
        self.template = env.from_string(tpl_path.read_text(encoding="utf-8"))
        log.info("ThinkerEngine ready (cache=%d tokens, eos=%d)", cache_tokens, self.eos_id)

    async def start(self):
        from exllamav3 import AsyncGenerator
        if self.generator is None:
            self.generator = AsyncGenerator(
                model=self.model,
                cache=self.cache,
                tokenizer=self.tokenizer,
                max_batch_size=self.max_batch_size,
            )

    async def close(self):
        if self.generator is not None:
            await self.generator.close()
            self.generator = None

    def build_prompt(self, messages: list[dict], tools: list[dict] | None, enable_thinking: bool, reserve_tokens: int = 1024):
        """Convert OpenAI messages (including input_audio WAVs) into (input_ids, embeddings),
        automatically trimming oversized tool outputs or oldest turns if near cache_tokens."""
        max_prompt = max(1024, self.cache_tokens - max(512, reserve_tokens) - 256)

        def _render(msgs: list[dict]):
            embeddings = []
            seen_aliases = set()
            # Qwen3.5 / Fish chat_template.jinja requires at most one system message at index 0.
            # Fold any mid-conversation system messages cleanly into index 0 so OpenAI clients never 400.
            sys_parts: list[str] = []
            non_sys: list[dict] = []
            for m in msgs:
                if m.get("role") == "system":
                    c = m.get("content")
                    if isinstance(c, str) and c.strip():
                        sys_parts.append(c.strip())
                    elif isinstance(c, list):
                        t = " ".join(it.get("text", "") for it in c if isinstance(it, dict) and it.get("text")).strip()
                        if t:
                            sys_parts.append(t)
                else:
                    non_sys.append(m)
            normalized = ([{"role": "system", "content": "\n\n".join(sys_parts)}] if sys_parts else []) + non_sys

            rendered_msgs = []
            for m in normalized:
                m_copy = dict(m)
                content = m.get("content")
                if isinstance(content, list):
                    text_parts = []
                    for item in content:
                        if not isinstance(item, dict):
                            text_parts.append({"type": "text", "text": str(item)})
                            continue
                        itype = item.get("type", "")
                        if itype == "input_audio":
                            ia = item.get("input_audio") or {}
                            mm = self.audio.encode_wav_b64(ia["data"], ia.get("format", "wav"))
                            if mm.text_alias not in seen_aliases:
                                embeddings.append(mm)
                                seen_aliases.add(mm.text_alias)
                            text_parts.append({"type": "text", "text": f"<|audio_start|>{mm.text_alias}<|audio_end|>"})
                        elif itype == "text" or "text" in item:
                            text_parts.append({"type": "text", "text": item.get("text", "")})
                        else:
                            text_parts.append(item)
                    m_copy["content"] = text_parts
                # Parse OpenAI stringified tool_calls[].function.arguments into dicts for Qwen3.5 Jinja |items filter
                if isinstance(m_copy.get("tool_calls"), list):
                    norm_calls = []
                    for tc in m_copy["tool_calls"]:
                        if not isinstance(tc, dict):
                            norm_calls.append(tc)
                            continue
                        tc_copy = dict(tc)
                        fn = tc_copy.get("function")
                        if isinstance(fn, dict):
                            fn_copy = dict(fn)
                            args = fn_copy.get("arguments")
                            if isinstance(args, str):
                                try:
                                    parsed = json.loads(args) if args.strip() else {}
                                    fn_copy["arguments"] = parsed if isinstance(parsed, dict) else {"value": parsed}
                                except Exception:
                                    fn_copy["arguments"] = {}
                            elif args is None:
                                fn_copy["arguments"] = {}
                            tc_copy["function"] = fn_copy
                        elif isinstance(tc_copy.get("arguments"), str):
                            args = tc_copy["arguments"]
                            try:
                                parsed = json.loads(args) if args.strip() else {}
                                tc_copy["arguments"] = parsed if isinstance(parsed, dict) else {"value": parsed}
                            except Exception:
                                tc_copy["arguments"] = {}
                        norm_calls.append(tc_copy)
                    m_copy["tool_calls"] = norm_calls
                rendered_msgs.append(m_copy)

            prompt_text = self.template.render(
                messages=rendered_msgs,
                tools=tools or None,
                add_generation_prompt=True,
                enable_thinking=enable_thinking,
            )
            input_ids = self.tokenizer.encode(
                prompt_text,
                encode_special_tokens=True,
                add_bos=False,
                embeddings=embeddings if embeddings else None,
            )
            return input_ids, embeddings

        work = [dict(m) for m in messages]

        # Tier 1 auto-compaction (zero latency): collapse stale tool outputs older than the last 2 non-tool turns
        non_tool_indices = [i for i, m in enumerate(work) if m.get("role") not in ("system", "tool")]
        recent_cutoff = non_tool_indices[-2] if len(non_tool_indices) >= 2 else 0
        for i, m in enumerate(work):
            if i < recent_cutoff and m.get("role") == "tool" and isinstance(m.get("content"), str) and len(m["content"]) > 400:
                m["content"] = "[Earlier tool output omitted — already answered above]"

        input_ids, embeddings = _render(work)
        compact_threshold = int(self.cache_tokens * 0.78)
        if input_ids.shape[-1] <= min(max_prompt, compact_threshold):
            return input_ids, embeddings

        # Tier 2 rolling compaction: if approaching 78% of 64K cache on a marathon call, digest oldest half into a
        # compact [Earlier in this conversation] block while keeping recent turns verbatim (frees ~20K-30K tokens)
        sys_prefix = [dict(work[0])] if work and work[0].get("role") == "system" else []
        rest = work[len(sys_prefix):]
        if len(rest) >= 8:
            cut = max(2, len(rest) // 2)
            # Never split right between an assistant tool_call and its tool output
            while cut < len(rest) - 2 and rest[cut].get("role") == "tool":
                cut += 1
            older, recent = rest[:cut], rest[cut:]
            digest_lines = []
            for m in older:
                role = m.get("role", "")
                c = m.get("content")
                if role == "assistant" and isinstance(c, str) and c.strip():
                    clean = c.split("</think>")[-1].strip()
                    if clean:
                        digest_lines.append(f"- Assistant: {clean[:220]}")
                elif role == "user":
                    if isinstance(c, str) and c.strip():
                        digest_lines.append(f"- User: {c.strip()[:160]}")
                    elif isinstance(c, list):
                        txt = " ".join(it.get("text", "") for it in c if isinstance(it, dict) and it.get("type") == "text").strip()
                        if txt:
                            digest_lines.append(f"- User: {txt[:160]}")
            if digest_lines:
                digest = (
                    "[Earlier in this conversation — compacted to stay within 64K context]\n"
                    + "\n".join(digest_lines[-16:])
                )
                compacted = sys_prefix + [{"role": "system", "content": digest}] + recent
                c_ids, c_embs = _render(compacted)
                if c_ids.shape[-1] <= max_prompt:
                    log.info("Tier-2 compacted prompt: %d -> %d tokens (%d older turns digested)",
                             input_ids.shape[-1], c_ids.shape[-1], len(older))
                    return c_ids, c_embs
                work = compacted
                input_ids, embeddings = c_ids, c_embs

        if input_ids.shape[-1] <= max_prompt:
            return input_ids, embeddings

        # Fallback safety net: trim remaining tool outputs and oldest turns if still over hard max_prompt
        log.warning("Prompt length %d exceeds hard budget %d; trimming tool outputs / old turns", input_ids.shape[-1], max_prompt)
        for cap in (6000, 2500):
            for m in work:
                if m.get("role") == "tool" and isinstance(m.get("content"), str) and len(m["content"]) > cap:
                    m["content"] = m["content"][:cap] + "\n...[truncated for context limit]"
            input_ids, embeddings = _render(work)
            if input_ids.shape[-1] <= max_prompt:
                return input_ids, embeddings

        sys_prefix = [work[0]] if work and work[0].get("role") == "system" else []
        rest = work[len(sys_prefix):]
        while len(rest) > 2 and input_ids.shape[-1] > max_prompt:
            rest.pop(0)
            while rest and rest[0].get("role") == "tool":
                rest.pop(0)
            input_ids, embeddings = _render(sys_prefix + rest)
        return input_ids, embeddings

    def make_sampler(self, temperature: float, top_p: float, top_k: int):
        from exllamav3.generator.sampler import ArgmaxSampler, ComboSampler

        if temperature is not None and temperature <= 0.0:
            return ArgmaxSampler()
        return ComboSampler(
            temperature=1.0 if temperature is None else float(temperature),
            top_p=1.0 if top_p is None else float(top_p),
            top_k=0 if (top_k is None or top_k < 0) else int(top_k),
        )


def create_app(engine: ThinkerEngine) -> FastAPI:
    from exllamav3 import AsyncJob

    from contextlib import asynccontextmanager
    @asynccontextmanager
    async def lifespan(_app):
        await engine.start()
        try:
            yield
        finally:
            await engine.close()
    app = FastAPI(title="Fish Realtime1-Mini-Thinker EXL3 Server", lifespan=lifespan)

    @app.get("/health")
    async def health():
        return {"ok": True, "model": engine.model_name}

    @app.get("/props")
    async def props():
        return {
            "modalities": {"audio": True, "vision": False},
            "default_generation_settings": {"n_ctx": engine.cache_tokens},
        }

    @app.get("/v1/models")
    async def list_models():
        return {
            "object": "list",
            "data": [{
                "id": engine.model_name,
                "object": "model",
                "owned_by": "fishaudio",
                "max_model_len": engine.cache_tokens,
            }],
        }

    @app.post("/v1/chat/completions")
    async def chat_completions(request: Request):
        body = await request.json()
        messages = body.get("messages") or []
        tools = body.get("tools")
        stream = bool(body.get("stream", False))
        temperature = body.get("temperature", 0.6)
        top_p = body.get("top_p", 1.0)
        top_k = body.get("top_k", -1)
        max_tokens = int(body.get("max_tokens", 2048))
        ctk = body.get("chat_template_kwargs") or {}
        enable_thinking = bool(ctk.get("enable_thinking", True))
        req_id = f"chatcmpl-{uuid.uuid4().hex[:16]}"
        created = int(time.time())
        model_id = body.get("model") or engine.model_name

        try:
            # Run on the main loop (serialized with ExLlamaV3 AsyncGenerator._run_iteration) so
            # FishCausalAudioEncoder never submits ROCm/HIP kernels concurrently from a worker thread.
            input_ids, embeddings = engine.build_prompt(messages, tools, enable_thinking)
        except Exception as exc:
            log.exception("Prompt build failed")
            raise HTTPException(status_code=400, detail=str(exc))

        # Clamp max_new_tokens so prompt + generation never overflows KV cache pages
        prompt_len = int(input_ids.shape[-1])
        avail_tokens = max(128, engine.cache_tokens - prompt_len - 256)
        eff_max_tokens = min(max_tokens, avail_tokens)

        sampler = engine.make_sampler(temperature, top_p, top_k)
        job = AsyncJob(
            engine.generator,
            input_ids=input_ids,
            max_new_tokens=eff_max_tokens,
            stop_conditions=[engine.eos_id],
            sampler=sampler,
            decode_special_tokens=True,
            embeddings=embeddings if embeddings else None,
        )

        if not stream:
            chunks = []
            try:
                async for res in job:
                    t = res.get("text")
                    if t:
                        chunks.append(t)
            except BaseException:
                await job.cancel()
                raise
            text = "".join(chunks)
            return JSONResponse({
                "id": req_id,
                "object": "chat.completion",
                "created": created,
                "model": model_id,
                "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
            })

        async def event_stream():
            try:
                async for res in job:
                    if await request.is_disconnected():
                        await job.cancel()
                        return
                    t = res.get("text")
                    if t:
                        chunk = {
                            "id": req_id,
                            "object": "chat.completion.chunk",
                            "created": created,
                            "model": model_id,
                            "choices": [{"index": 0, "delta": {"content": t}, "finish_reason": None}],
                        }
                        yield f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n"
                    if res.get("eos"):
                        done_chunk = {
                            "id": req_id,
                            "object": "chat.completion.chunk",
                            "created": created,
                            "model": model_id,
                            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                        }
                        yield f"data: {json.dumps(done_chunk)}\n\n"
                        yield "data: [DONE]\n\n"
                        return
                yield "data: [DONE]\n\n"
            except (asyncio.CancelledError, GeneratorExit):
                await job.cancel()
                raise
            except Exception as exc:
                log.exception("Streaming error")
                await job.cancel()
                yield f"data: {json.dumps({"error": str(exc)})}\n\n"

        return StreamingResponse(event_stream(), media_type="text/event-stream")

    return app


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--model-dir", type=Path, required=True)
    p.add_argument("--audio-code-dir", type=Path, default=Path(__file__).resolve().parent / "fish_audio_encoder")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8000)
    p.add_argument("--cache-tokens", type=int, default=16384)
    p.add_argument("--max-batch-size", type=int, default=2)
    p.add_argument("--device", default="cuda:0")
    p.add_argument("--gpu-split", default=None)
    args = p.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    faulthandler.enable()
    try:
        faulthandler.register(signal.SIGUSR1)
    except Exception:
        pass
    engine = ThinkerEngine(
        model_dir=args.model_dir,
        audio_code_dir=args.audio_code_dir,
        cache_tokens=args.cache_tokens,
        max_batch_size=args.max_batch_size,
        device=args.device,
        gpu_split=args.gpu_split,
    )
    app = create_app(engine)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
