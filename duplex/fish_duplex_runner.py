#!/usr/bin/env python3
"""Launcher for Fish Audio fish_duplex with native audio.cpp S2-Pro SSE streaming TTS support.

Zero modifications required to upstream fishaudio/fish-realtime: adds an AudioCppS2Pro
backend talking directly to audiocpp_server's POST /v1/audio/speech SSE endpoint
(44.1 kHz PCM chunks resampled via soxr to 24 kHz for the OpenAI Realtime WebSocket).
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import json
import logging
import os
import sys
import uuid
from pathlib import Path

import aiohttp
import numpy as np
import soxr
from aiohttp import web


def run():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--fish-realtime-dir", type=Path, default=Path("/workspace/research/fish-realtime/realtime"))
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8795)
    p.add_argument("--max-sessions", type=int, default=2)
    p.add_argument("--no-fillers", action="store_true")
    p.add_argument("--instructions", default="You are a helpful voice assistant. Keep your replies short and conversational.")
    p.add_argument("--atd-url", default="ws://127.0.0.1:9300/v1/atd/session")
    p.add_argument("--thinker-url", default="http://127.0.0.1:8000/v1")
    p.add_argument("--thinker-model", default="fishaudio/realtime1-mini-thinker")
    p.add_argument("--temperature", type=float, default=0.6)
    p.add_argument("--no-thinking", action="store_true")
    p.add_argument("--tts-url", default="http://127.0.0.1:8091/v1")
    p.add_argument("--tts-model", default="fishaudio/s2-pro")
    p.add_argument("--tts-concurrency", type=int, default=1)
    args = p.parse_args()

    sys.path.insert(0, str(args.fish_realtime_dir))
    import re
    from fish_duplex import server as fd_server, session as fd_session, thinker as fd_thinker
    from fish_duplex.audio import to_float, to_int16
    from fish_duplex.rawtext import RawText
    from fish_duplex.session import Session as _OrigSession
    from fish_duplex.thinker import Event, Thinker, ToolCall, _message
    from fish_duplex.tts import _Tts

    # Calm holding-phrase cadence & generous stuck timeout for long tool calls (e.g. run_python scripts):
    # Upstream defaults (HOLD_AFTER_S=3.0, STILL_AFTER_S=0.6, STUCK_AFTER_S=12.0) spammed
    # "One sec / Still looking / Just a few more seconds" every 0.6s and killed long tool-call generation at 12s.
    fd_session.HOLD_AFTER_S = 4.0
    fd_session.STILL_AFTER_S = 8.0
    fd_session.MAX_HOLDS = 2
    fd_session.STUCK_AFTER_S = 45.0

    class HeartbeatThinker(Thinker):
        """Extends Thinker.step to emit progress heartbeats while streaming <tool_call> arguments too,
        so long code-generation tool calls (like run_python HTML dashboards) are never killed as 'stuck'."""

        async def step(self, history: list[dict], tools: list[dict]):
            body = {"model": self.model, "messages": [_message(m) for m in history], "stream": True, **self.options}
            if tools:
                body["tools"] = tools
                if not self.server_parses:
                    body["tool_choice"] = "none"
            calls: dict[int, ToolCall] = {}
            raw = RawText(tools, self.think and not self.server_cuts_thinking)
            timeout = aiohttp.ClientTimeout(total=None, sock_connect=10, sock_read=120)
            async with self.http.post(self.url, json=body, headers=self.headers, timeout=timeout) as reply:
                if reply.status != 200:
                    raise RuntimeError(f"agent model: HTTP {reply.status}: {(await reply.text())[:300]}")
                async for line in reply.content:
                    line = line.strip()
                    if not line.startswith(b"data:") or line == b"data: [DONE]":
                        continue
                    data = json.loads(line[5:])
                    if data.get("error"):
                        raise RuntimeError(f"agent model: {str(data['error'])[:300]}")
                    for choice in data.get("choices") or []:
                        delta = choice.get("delta") or {}
                        if delta.get("reasoning_content") or delta.get("reasoning"):
                            raw.thinking, self.server_cuts_thinking = False, True
                            yield Event("thinking")
                        content_piece = delta.get("content") or ""
                        text, name = raw.push(content_piece)
                        if raw.thinking or (raw.calling and content_piece):
                            yield Event("thinking")
                        if text:
                            yield Event("text", text)
                        if name:
                            yield Event("tool_start", name)
                        for part in delta.get("tool_calls") or []:
                            call = calls.setdefault(part.get("index", 0), ToolCall("", "", ""))
                            function = part.get("function") or {}
                            call.id = part.get("id") or call.id
                            call.arguments += function.get("arguments") or ""
                            if function.get("name") and not call.name:
                                call.name = function["name"]
                                yield Event("tool_start", call.name)
                            else:
                                yield Event("thinking")
            if raw.rest():
                yield Event("text", raw.rest())
            for name, arguments in raw.calls():
                calls[len(calls)] = ToolCall("", name, json.dumps(arguments, ensure_ascii=False))
            if calls:
                for i, call in calls.items():
                    call.id, call.arguments = call.id or f"call_{uuid.uuid4().hex[:20]}", call.arguments or "{}"
                yield Event("calls", calls=tuple(calls[i] for i in sorted(calls)))

    # Allow local audio.cpp voice preset names (e.g. "agent", custom cloned voices)
    # in OpenAI Realtime session.update -> audio.output.voice (upstream only allowed 32-hex Fish Cloud IDs).
    _orig_configure = _OrigSession._configure
    _LOCAL_VOICE_RE = re.compile(r"^[A-Za-z0-9_-]{1,48}$")

    def _patched_configure(self, session: dict) -> None:
        _orig_configure(self, session)
        audio = session.get("audio") or {}
        voice = (audio.get("output") or {}).get("voice") or session.get("voice")
        if voice == "" or voice is None:
            if "voice" in (audio.get("output") or {}) or "voice" in session:
                self.voice = None
        elif isinstance(voice, str) and _LOCAL_VOICE_RE.fullmatch(voice):
            self.voice = voice

    _OrigSession._configure = _patched_configure

    _SCALE_WORDS = {"K": "thousand", "M": "million", "B": "billion"}
    _cents = lambda s: int(s) * 10 if len(s) == 1 else int(s)
    _TTS_UNIT_SUBS = [
        (re.compile(r"\$0\.(\d{1,2})\s*/\s*(?:hr|hour)\b", re.I), lambda m: f"{_cents(m.group(1))} cents an hour"),
        (re.compile(r"\$0\.(\d{1,2})\s*/\s*kWh\b", re.I), lambda m: f"{_cents(m.group(1))} cents per kilowatt hour"),
        (re.compile(r"\$0\.(\d{1,2})\b"), lambda m: f"{_cents(m.group(1))} cents"),
        (re.compile(r"\$(\d[\d,]*(?:\.\d+)?)\s*/\s*(?:yr|year)\b", re.I), r"\1 dollars a year"),
        (re.compile(r"\$(\d[\d,]*(?:\.\d+)?)\s*/\s*(?:mo|month)\b", re.I), r"\1 dollars a month"),
        (re.compile(r"\$(\d[\d,]*(?:\.\d+)?)\s*/\s*(?:hr|hour)\b", re.I), r"\1 dollars an hour"),
        (re.compile(r"\$(\d[\d,]*(?:\.\d+)?)\s*/\s*kWh\b", re.I), r"\1 dollars per kilowatt hour"),
        (re.compile(r"\$(\d[\d,]*(?:\.\d+)?)\s*([KMB])\b"), lambda m: f"{m.group(1)} {_SCALE_WORDS[m.group(2)]} dollars"),
        (re.compile(r"\$(\d[\d,]*(?:\.\d+)?)\b"), r"\1 dollars"),
        (re.compile(r"€(\d[\d,]*(?:\.\d+)?)\b"), r"\1 euros"),
        (re.compile(r"£(\d[\d,]*(?:\.\d+)?)\b"), r"\1 pounds"),
        (re.compile(r"₹(\d[\d,]*(?:\.\d+)?)\b"), r"\1 rupees"),
        (re.compile(r"¥(\d[\d,]*(?:\.\d+)?)\b"), r"\1 yen"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*%"), r"\1 percent"),
        (re.compile(r"\bkWh\b", re.I), "kilowatt hours"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:GiB|GB)/s\b", re.I), r"\1 gigabytes per second"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:MiB|MB)/s\b", re.I), r"\1 megabytes per second"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*tok(?:ens?)?/s\b", re.I), r"\1 tokens per second"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:TiB|TB)\b"), r"\1 terabytes"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:GiB|GB)\b"), r"\1 gigabytes"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:MiB|MB)\b"), r"\1 megabytes"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:KiB|KB)\b"), r"\1 kilobytes"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*°\s*C\b"), r"\1 degrees Celsius"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*°\s*F\b"), r"\1 degrees Fahrenheit"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*ms\b"), r"\1 milliseconds"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*W\b"), r"\1 watts"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*MHz\b"), r"\1 megahertz"),
        (re.compile(r"\b(\d+(?:\.\d+)?)\s*GHz\b"), r"\1 gigahertz"),
        (re.compile(r"\b(?:GiB|GB)\b"), "gigabytes"),
        (re.compile(r"\b(?:MiB|MB)\b"), "megabytes"),
        (re.compile(r"\b(?:TiB|TB)\b"), "terabytes"),
        (re.compile(r"\bVRAM\b"), "V-RAM"),
        (re.compile(r"\bFP16\b"), "F-P 16"),
        (re.compile(r"\bBF16\b"), "B-F 16"),
        (re.compile(r"\bINT4\b"), "int 4"),
        (re.compile(r"\bINT8\b"), "int 8"),
    ]

    def _speakable(text: str) -> str:
        out = text
        for pat, rep in _TTS_UNIT_SUBS:
            out = pat.sub(rep, out)
        return out

    class AudioCppS2Pro(_Tts):
        """Streams PCM chunks from audiocpp_server POST /v1/audio/speech (SSE or raw PCM)."""

        def __init__(self, http: aiohttp.ClientSession, base_url: str, model: str, concurrency: int = 1):
            super().__init__(http, base_url.rstrip("/") + "/audio/speech", concurrency)
            self.model = model

        def body(self, text: str, voice) -> dict:
            payload = {
                "model": self.model,
                "input": _speakable(text),
                "response_format": "pcm",
                "stream": True,
            }
            if voice:
                payload["voice"] = voice
            return payload

        async def stream(self, text: str, rate: int, voice=None):
            headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
            last = None
            for attempt in range(3):
                got = False
                try:
                    async with self.slots, self.http.post(
                        self.url,
                        json=self.body(text, voice),
                        headers=headers,
                        timeout=aiohttp.ClientTimeout(total=120, sock_connect=10),
                    ) as r:
                        if r.status != 200:
                            raise aiohttp.ClientError(f"HTTP {r.status}: {(await r.text())[:200]}")
                        ctype = (r.headers.get("Content-Type") or "").lower()
                        native_rate = self.native_rate
                        resampler = None
                        if "text/event-stream" in ctype:
                            buf = b""
                            async for raw in r.content.iter_any():
                                buf += raw
                                while b"\n" in buf:
                                    line_b, buf = buf.split(b"\n", 1)
                                    line = line_b.decode("utf-8", errors="ignore").strip()
                                    if not line.startswith("data:"):
                                        continue
                                    payload = line[5:].strip()
                                    if not payload or payload == "[DONE]":
                                        continue
                                    obj = json.loads(payload)
                                    if obj.get("sample_rate"):
                                        native_rate = int(obj["sample_rate"])
                                    if obj.get("type") == "speech.audio.delta" and obj.get("audio"):
                                        pcm_bytes = base64.b64decode(obj["audio"])
                                        cut = len(pcm_bytes) // 2 * 2
                                        if cut == 0:
                                            continue
                                        pcm = np.frombuffer(pcm_bytes[:cut], dtype="<i2")
                                        if rate != native_rate:
                                            if resampler is None:
                                                resampler = soxr.ResampleStream(native_rate, rate, 1, dtype="float32", quality="HQ")
                                            pcm = to_int16(resampler.resample_chunk(to_float(pcm)))
                                        if len(pcm):
                                            got = True
                                            yield pcm
                                    elif "error" in obj:
                                        raise aiohttp.ClientError(str(obj["error"]))
                        else:
                            # Fallback for servers returning raw PCM16 bytes directly
                            carry = b""
                            async for data in r.content.iter_any():
                                data = carry + data
                                cut = len(data) // 2 * 2
                                carry, pcm = data[cut:], np.frombuffer(data[:cut], dtype="<i2")
                                if rate != native_rate:
                                    if resampler is None:
                                        resampler = soxr.ResampleStream(native_rate, rate, 1, dtype="float32", quality="HQ")
                                    pcm = to_int16(resampler.resample_chunk(to_float(pcm)))
                                if len(pcm):
                                    got = True
                                    yield pcm
                        if resampler is not None:
                            tail = to_int16(resampler.resample_chunk(np.zeros(0, dtype=np.float32), last=True))
                            if len(tail):
                                got = True
                                yield tail
                    if got:
                        return
                    last = "no audio"
                except (aiohttp.ClientError, asyncio.TimeoutError) as exc:
                    if got:
                        raise RuntimeError(f"speech broke off in {text[:40]!r}: {exc}") from exc
                    last = exc
                await asyncio.sleep(0.3 * 2 ** attempt)
            raise RuntimeError(f"no speech for {text[:40]!r}: {last}")

    async def custom_start(app: web.Application) -> None:
        app[fd_server.HTTP] = http = aiohttp.ClientSession(connector=aiohttp.TCPConnector(limit=0, keepalive_timeout=2))
        app[fd_server.THINKER] = HeartbeatThinker(
            http, args.thinker_url, args.thinker_model, None,
            args.temperature, think=not args.no_thinking, server_parses=False,
        )
        app[fd_server.TTS] = AudioCppS2Pro(http, args.tts_url, args.tts_model, args.tts_concurrency)

    app = web.Application()
    app[fd_server.ARGS] = args
    app[fd_server.SESSIONS] = set()
    app.router.add_get("/v1/realtime", fd_server.realtime)
    app.router.add_get("/health", fd_server.health)
    app.on_startup.append(custom_start)
    app.on_cleanup.append(fd_server.stop)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    web.run_app(app, host=args.host, port=args.port, print=None, access_log=None)


if __name__ == "__main__":
    run()
