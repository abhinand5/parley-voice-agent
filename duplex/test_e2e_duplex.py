#!/usr/bin/env python3
"""End-to-end live full-duplex WebSocket verification against ws://127.0.0.1:8795/v1/realtime."""
from __future__ import annotations

import asyncio
import base64
import json
import sys
import time
import wave
from pathlib import Path

import aiohttp
import numpy as np
import soxr


def load_pcm24k(wav_path: Path) -> bytes:
    with wave.open(str(wav_path), "rb") as w:
        sr, ch = w.getframerate(), w.getnchannels()
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        pcm = pcm.reshape(-1, ch).mean(axis=1)
    if sr != 24000:
        pcm = soxr.resample(pcm, sr, 24000, quality="HQ")
    return np.clip(np.round(pcm * 32767.0), -32768, 32767).astype("<i2").tobytes()


async def run_test(wav_path: Path, out_wav: Path, url: str = "ws://127.0.0.1:8795/v1/realtime"):
    pcm = load_pcm24k(wav_path)
    # Append 2.5s of silence so ATD detects turn_end naturally
    silence = bytes(int(24000 * 2.5) * 2)
    full_audio = pcm + silence
    chunk_bytes = int(24000 * 0.08) * 2  # 80ms chunks

    reply_pcm = bytearray()
    transcripts = []
    events_seen = []
    t_speech_end = None
    t_first_audio = None

    async with aiohttp.ClientSession() as http:
        async with http.ws_connect(url, max_msg_size=2**24) as ws:
            await ws.send_json({
                "type": "session.update",
                "session": {
                    "type": "realtime",
                    "instructions": "You are a concise voice assistant. Answer in one short sentence.",
                    "audio": {
                        "input": {"format": {"type": "audio/pcm", "rate": 24000}},
                        "output": {"format": {"type": "audio/pcm", "rate": 24000}},
                    },
                },
            })

            done = asyncio.Event()

            async def reader():
                nonlocal t_first_audio
                async for msg in ws:
                    if msg.type != aiohttp.WSMsgType.TEXT:
                        break
                    ev = json.loads(msg.data)
                    et = ev.get("type", "")
                    if et not in ("response.output_audio.delta",):
                        events_seen.append(et)
                        print(f"[EV] {et}: {json.dumps(ev)[:160]}")
                    if et == "response.output_audio.delta":
                        if t_first_audio is None:
                            t_first_audio = time.perf_counter()
                        reply_pcm.extend(base64.b64decode(ev["delta"]))
                    elif et == "response.output_audio_transcript.delta":
                        transcripts.append(ev.get("delta", ""))
                    elif et == "response.done":
                        done.set()
                        return
                    elif et == "error":
                        print("[ERROR]", ev)
                        done.set()
                        return

            rtask = asyncio.create_task(reader())

            # Stream caller audio in ~80ms frames (2x real-time pace for fast test, then keep silence flowing)
            for off in range(0, len(full_audio), chunk_bytes):
                if done.is_set():
                    break
                if t_speech_end is None and off >= len(pcm):
                    t_speech_end = time.perf_counter()
                await ws.send_json({
                    "type": "input_audio_buffer.append",
                    "audio": base64.b64encode(full_audio[off:off + chunk_bytes]).decode("ascii"),
                })
                await asyncio.sleep(0.04)

            # Keep streaming silence ticks while waiting up to 30s for response.done
            t_wait = time.perf_counter()
            zero_chunk = base64.b64encode(bytes(chunk_bytes)).decode("ascii")
            while not done.is_set() and (time.perf_counter() - t_wait) < 30.0:
                await ws.send_json({"type": "input_audio_buffer.append", "audio": zero_chunk})
                await asyncio.sleep(0.08)

            await ws.close()
            await rtask

    if reply_pcm:
        with wave.open(str(out_wav), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(24000)
            w.writeframes(bytes(reply_pcm))
    dur = (len(reply_pcm) / 2) / 24000.0
    ttfa = (t_first_audio - t_speech_end) * 1000 if (t_first_audio and t_speech_end) else -1
    print(f"\n=== E2E FULL-DUPLEX SUMMARY ===")
    full_txt = "".join(transcripts)
    print(f"Transcript: {full_txt!r}")
    print(f"Reply audio: {dur:.2f}s ({len(reply_pcm)} bytes) -> {out_wav}")
    print(f"End-of-speech to first audio: {ttfa:.0f} ms")
    print(f"Events: {events_seen}")
    assert len(reply_pcm) > 4800, "No reply audio received!"


if __name__ == "__main__":
    wav_in = Path(sys.argv[1])
    wav_out = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("/tmp/duplex_reply.wav")
    ws_url = sys.argv[3] if len(sys.argv) > 3 else "ws://127.0.0.1:8795/v1/realtime"
    asyncio.run(run_test(wav_in, wav_out, ws_url))
