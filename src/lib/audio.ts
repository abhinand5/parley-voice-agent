// Microphone capture, voice-activity detection and WAV helpers.
import { effectiveInput, onInputChange } from './devices';

export const TARGET_RATE = 16000;
/** Gemma audio input is limited to ~30 s per clip. */
export const MAX_CLIP_SEC = 30;

const WORKLET_SRC = `
class PcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0];
    if (ch && ch[0]) this.port.postMessage(ch[0].slice(0));
    return true;
  }
}
registerProcessor('pcm-capture', PcmCapture);
`;

// ---------- encoding helpers ----------
export function resample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return input;
  const ratio = from / to;
  const outLen = Math.floor(input.length / ratio);
  const out = new Float32Array(outLen);
  const half = Math.max(0.5, ratio / 2);
  for (let i = 0; i < outLen; i++) {
    const c = i * ratio;
    const a = Math.max(0, Math.floor(c - half));
    const b = Math.min(input.length - 1, Math.ceil(c + half));
    let sum = 0;
    for (let k = a; k <= b; k++) sum += input[k];
    out[i] = sum / (b - a + 1);
  }
  return out;
}

export function encodeWav(samples: Float32Array, rate: number): ArrayBuffer {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE');
  w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}

export function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function fromBase64(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

/** Peak-normalize quiet recordings so the model hears them clearly. */
function normalize(x: Float32Array): Float32Array {
  let peak = 0;
  for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
  if (peak < 1e-4 || peak > 0.5) return x;
  const g = Math.min(0.9 / peak, 8);
  return x.map((s) => s * g);
}

export interface Clip {
  wavBase64: string;
  duration: number;
  /** ~64 bars of peak amplitude for the waveform UI */
  peaks: number[];
}

export function makeClip(samples: Float32Array, rate: number, outRate = TARGET_RATE): Clip {
  const x = normalize(resample(samples, rate, outRate));
  return { wavBase64: toBase64(encodeWav(x, outRate)), duration: x.length / outRate, peaks: peaksOf(x, 64) };
}

export function peaksOf(x: Float32Array, bars: number): number[] {
  const step = Math.max(1, Math.floor(x.length / bars));
  const out: number[] = [];
  for (let i = 0; i < bars; i++) {
    let p = 0;
    for (let k = i * step; k < Math.min(x.length, (i + 1) * step); k++) p = Math.max(p, Math.abs(x[k]));
    out.push(p);
  }
  const max = Math.max(...out, 1e-3);
  return out.map((p) => p / max);
}

/** Decode any browser-supported audio file (mp3, m4a, ogg, webm, wav…) to a mono WAV clip. */
export async function fileToClip(file: Blob, outRate = TARGET_RATE, maxSec = Infinity): Promise<Clip> {
  const ctx = new AudioContext();
  try {
    const ab = await ctx.decodeAudioData(await file.arrayBuffer());
    const n = Math.min(ab.length, Math.floor(maxSec * ab.sampleRate));
    const mono = new Float32Array(n);
    for (let c = 0; c < ab.numberOfChannels; c++) {
      const d = ab.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += d[i] / ab.numberOfChannels;
    }
    return makeClip(mono, ab.sampleRate, outRate);
  } finally {
    ctx.close();
  }
}

export async function wavPeaks(b64: string, bars = 64): Promise<number[]> {
  const ctx = new AudioContext();
  try {
    const ab = await ctx.decodeAudioData(fromBase64(b64));
    return peaksOf(ab.getChannelData(0), bars);
  } finally {
    ctx.close();
  }
}

// ---------- microphone ----------
export interface MicOptions {
  /** 'manual' records between start()/stop(); 'vad' emits utterances automatically */
  mode: 'manual' | 'vad';
  silenceMs?: number;
  /** 0..1, higher = picks up quieter speech */
  sensitivity?: number;
  onLevel?: (rms: number, speaking: boolean) => void;
  onSpeechStart?: () => void;
  onUtterance?: (clip: Clip) => void;
  maxSec?: number;
  /** output sample rate of emitted clips (default 16 kHz) */
  outRate?: number;
  /** VAD mode: end the utterance after `silenceMs` of silence (default true). When false, call commit(). */
  endOnSilence?: boolean;
  /** called after the mic (re)opens, with the label of the device in use */
  onDevice?: (label: string) => void;
}

/** Join WAV clips produced by makeClip (16-bit mono) with a short gap between them. */
export function concatClips(b64s: string[], gapSec = 0.3, maxSec = Infinity): Clip {
  const bufs = b64s.map(fromBase64);
  const rate = new DataView(bufs[0]).getUint32(24, true);
  const gap = Math.round(rate * gapSec);
  const parts = bufs.map((b) => new Int16Array(b.slice(44)));
  const total = Math.min(parts.reduce((a, p) => a + p.length, 0) + gap * (parts.length - 1), Math.floor(maxSec * rate));
  const out = new Float32Array(total);
  let o = 0;
  parts.forEach((p, i) => {
    if (i > 0) o += gap;
    for (let k = 0; k < p.length && o < total; k++) out[o++] = p[k] / 32768;
  });
  return { wavBase64: toBase64(encodeWav(out, rate)), duration: total / rate, peaks: peaksOf(out, 64) };
}

export class Mic {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: AudioWorkletNode | null = null;
  private opts: MicOptions;
  private chunks: Float32Array[] = [];
  private preroll: Float32Array[] = [];
  private recording = false;
  private paused = false;
  private closed = false;
  // vad state
  private noise = 0.005;
  private speechMs = 0;
  private silenceMs = 0;
  private speaking = false;
  private recordedSamples = 0;

  constructor(opts: MicOptions) {
    this.opts = opts;
  }

  get rate() {
    return this.ctx?.sampleRate ?? 48000;
  }

  setOptions(o: Partial<MicOptions>) {
    this.opts = { ...this.opts, ...o };
  }

  private unsubPref: (() => void) | null = null;

  async open() {
    this.closed = false;
    await this.acquire();
    if (!this.closed) {
      navigator.mediaDevices.addEventListener?.('devicechange', this.onDeviceChange);
      // user picked another microphone → switch (not in the middle of an utterance)
      this.unsubPref = onInputChange(() => {
        if (!this.speaking && !(this.opts.mode === 'manual' && this.recordedSamples)) void this.restart();
      });
    }
  }

  // ---- device switches (headphones in/out, Bluetooth) ----
  private restartTimer = 0;
  private restarting = false;

  /** A device appeared/disappeared: re-acquire the default mic, unless mid-utterance. */
  private onDeviceChange = () => {
    if (this.opts.mode !== 'vad' || this.suspended) return;
    clearTimeout(this.restartTimer);
    this.restartTimer = window.setTimeout(() => { if (!this.speaking && !this.suspended) void this.restart(); }, 400);
  };

  /** The input device went away. */
  private onTrackEnded = () => {
    if (this.closed) return;
    if (this.opts.mode === 'manual') {
      const clip = this.stop(); // keep what was recorded so far
      if (clip) this.opts.onUtterance?.(clip);
      return;
    }
    void this.restart();
  };

  private async restart() {
    if (this.restarting || this.closed || this.suspended) return;
    this.restarting = true;
    try {
      this.teardown();
      this.resetVad();
      this.preroll = [];
      await this.acquire();
    } catch {
      /* no mic available right now; the next devicechange retries */
    } finally {
      this.restarting = false;
    }
  }

  private teardown() {
    this.node?.port.close();
    this.node?.disconnect();
    this.stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.stream = null;
    this.node = null;
  }

  private async acquire() {
    const base: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
    const id = await effectiveInput();
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: id ? { ...base, deviceId: { exact: id } } : base });
    } catch (e) {
      if (!id) throw e;
      stream = await navigator.mediaDevices.getUserMedia({ audio: base }); // chosen mic unavailable → default
    }
    this.stream = stream;
    if (this.closed) return this.close();
    stream.getAudioTracks().forEach((t) => { t.onended = this.onTrackEnded; });
    // Render to no output device: capture must not depend on (or break with) the speakers.
    try {
      this.ctx = new AudioContext({ sinkId: { type: 'none' } } as unknown as AudioContextOptions);
    } catch {
      this.ctx = new AudioContext();
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'text/javascript' }));
    await this.ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    if (this.closed) return this.close();
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'pcm-capture');
    const sink = this.ctx.createGain();
    sink.gain.value = 0;
    src.connect(this.node);
    this.node.connect(sink).connect(this.ctx.destination);
    this.node.port.onmessage = (e: MessageEvent<Float32Array>) => this.onFrame(e.data);
    if (this.opts.mode === 'manual') this.recording = true;
    this.opts.onDevice?.(this.deviceLabel);
  }

  /** Temporarily ignore input (e.g. while the assistant is speaking). */
  pause(p: boolean) {
    this.paused = p;
    if (p) this.resetVad();
  }

  private suspended = false;

  /**
   * Fully release the underlying capture stream (e.g. while playing back on a Bluetooth speaker)
   * so the OS/PipeWire can switch the Bluetooth device back from 8 kHz HFP to 48 kHz Hi-Fi A2DP.
   */
  suspendCapture() {
    if (this.suspended || this.closed) return;
    this.suspended = true;
    this.paused = true;
    this.resetVad();
    this.preroll = [];
    this.teardown();
  }

  /** Re-open the capture stream after suspendCapture(). */
  async resumeCapture() {
    if (this.closed) return;
    const wasSuspended = this.suspended;
    this.suspended = false;
    this.paused = false;
    this.resetVad();
    if (wasSuspended || !this.stream) {
      await this.acquire();
    }
  }

  private resetVad() {
    this.speaking = false;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.chunks = [];
    this.recordedSamples = 0;
    if (this.opts.mode === 'vad') this.recording = false;
  }

  private onFrame(frame: Float32Array) {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const rms = Math.sqrt(sum / frame.length);
    const frameMs = (frame.length / this.rate) * 1000;
    const maxSec = this.opts.maxSec ?? MAX_CLIP_SEC;

    if (this.opts.mode === 'manual') {
      this.opts.onLevel?.(rms, true);
      if (!this.recording) return;
      this.chunks.push(frame);
      this.recordedSamples += frame.length;
      if (this.recordedSamples / this.rate >= maxSec) this.opts.onUtterance?.(this.finish());
      return;
    }

    // --- VAD mode ---
    this.opts.onLevel?.(this.paused ? 0 : rms, this.speaking);
    if (this.paused) return;
    const sens = this.opts.sensitivity ?? 0.5;
    const minThr = 0.004 + (1 - sens) * 0.03;
    const thr = Math.max(minThr, this.noise * 2.8);

    if (!this.speaking) {
      // adapt noise floor only on non-speech frames
      if (rms < thr) this.noise = this.noise * 0.97 + rms * 0.03;
      this.preroll.push(frame);
      const maxPre = Math.ceil((0.35 * this.rate) / frame.length);
      while (this.preroll.length > maxPre) this.preroll.shift();
      if (rms > thr) {
        this.speechMs += frameMs;
        if (this.speechMs >= 90) {
          this.speaking = true;
          this.recording = true;
          this.silenceMs = 0;
          this.chunks = [...this.preroll];
          this.recordedSamples = this.chunks.reduce((a, c) => a + c.length, 0);
          this.preroll = [];
          this.opts.onSpeechStart?.();
        }
      } else {
        this.speechMs = Math.max(0, this.speechMs - frameMs / 2);
      }
      return;
    }

    this.chunks.push(frame);
    this.recordedSamples += frame.length;
    if (rms < thr * 0.8) this.silenceMs += frameMs;
    else this.silenceMs = 0;
    const tooLong = this.recordedSamples / this.rate >= maxSec;
    const silent = this.opts.endOnSilence !== false && this.silenceMs >= (this.opts.silenceMs ?? 900);
    if (silent || tooLong) {
      const speechSec = this.recordedSamples / this.rate - this.silenceMs / 1000;
      const clip = this.finish();
      if (speechSec >= 0.35) this.opts.onUtterance?.(clip);
    }
  }

  private finish(): Clip {
    const all = new Float32Array(this.recordedSamples);
    let o = 0;
    for (const c of this.chunks) { all.set(c.subarray(0, Math.min(c.length, all.length - o)), o); o += c.length; }
    // trim trailing silence (keep 200ms)
    const keep = Math.floor(0.2 * this.rate);
    const trimmed = this.opts.mode === 'vad' ? all.subarray(0, Math.max(keep, all.length - Math.floor((this.silenceMs / 1000) * this.rate) + keep)) : all;
    const clip = makeClip(trimmed, this.rate, this.opts.outRate);
    this.resetVad();
    if (this.opts.mode === 'manual') this.recording = false;
    return clip;
  }

  /** VAD mode: is speech currently being recorded? */
  get capturing() {
    return this.speaking;
  }

  /** Label of the microphone actually in use (after open/restart). */
  get deviceLabel(): string {
    return this.stream?.getAudioTracks()[0]?.label ?? '';
  }

  /** VAD mode with endOnSilence=false: end the current utterance now and emit it. */
  commit(): boolean {
    if (!this.speaking || !this.recordedSamples) return false;
    const speechSec = this.recordedSamples / this.rate - this.silenceMs / 1000;
    const clip = this.finish();
    if (speechSec >= 0.35) this.opts.onUtterance?.(clip);
    return true;
  }

  /** Manual mode: stop and return the clip. */
  stop(): Clip | null {
    if (!this.recordedSamples) return null;
    return this.finish();
  }

  close() {
    this.closed = true;
    clearTimeout(this.restartTimer);
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.onDeviceChange);
    this.unsubPref?.();
    this.unsubPref = null;
    this.teardown();
  }
}
