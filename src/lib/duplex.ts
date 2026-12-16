// Full-Duplex Realtime WebSocket client for Fish Realtime1-Mini (OpenAI Realtime GA protocol).
// - Streams continuous 24 kHz PCM16 mono mic audio (sending silence while muted so server playout clock stays alive)
// - Captures each spoken caller utterance into a native Parley WAV Clip (with 500 ms preroll) for waveform playback
// - Plays incoming 24 kHz PCM16 deltas gaplessly with instant barge-in flush on speech_started
// - Tracks exact Web Audio playback timing per caption sentence for Spotify-style live CC highlighting
import type { OpenAiTool } from '../types';
import { makeClip, resample, toBase64, type Clip } from './audio';
import { effectiveInput, effectiveOutput, onInputChange, onOutputChange } from './devices';
import type { CaptionState } from './speech';

export const DUPLEX_RATE = 24000;
const CHUNK_SAMPLES = 960; // 40 ms @ 24 kHz
const PREROLL_CHUNKS = 14; // ~560 ms preroll so ATD speech_started never clips word #1
const MAX_UTTERANCE_SAMPLES = DUPLEX_RATE * 60; // cap stored user clip at 60 s

const WORKLET_SRC = `
class DuplexCapture extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0];
    if (ch && ch[0]) this.port.postMessage(ch[0].slice(0));
    return true;
  }
}
registerProcessor('duplex-capture', DuplexCapture);
`;

/** Exact holding/filler phrases emitted by fish_duplex while waiting on tools or slow turns. */
const HOLDING_PHRASES = new Set([
  'let me pull that up.',
  'one sec, let me check on that.',
  'let me take a look.',
  'let me check on that.',
  'one moment, let me check that for you.',
  'let me look that up for you.',
  'give me just a sec.',
  'one moment here.',
  'one sec, please.',
  'just a moment here.',
  'one sec.',
  'give me a sec.',
  'just a sec.',
  'one moment.',
  'still looking, one sec.',
  'thanks for hanging on, still checking.',
  'just a few more seconds.',
  '好的，我帮您查一下。',
  '稍等，我正在查。',
  '请您稍等。',
  '稍等片刻。',
  '请稍等。',
  '稍等一下。',
  '感谢您的耐心，我还在查。',
  '马上就好，谢谢您的等待。',
]);

export function isHoldingPhrase(text: string): boolean {
  return HOLDING_PHRASES.has(text.trim().toLowerCase());
}

export type DuplexState = 'connecting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'paused' | 'error';

export interface DuplexSeedMessage {
  role: 'user' | 'assistant';
  text: string;
}

export interface DuplexCallbacks {
  instructions: string;
  voice?: string;
  tools?: OpenAiTool[];
  seedHistory?: DuplexSeedMessage[];
  onState?: (s: DuplexState) => void;
  onDevice?: (micLabel: string) => void;
  onUserSpeechStart?: (itemId: string) => void;
  onUserTurnCommitted?: (itemId: string, clip: Clip | null) => void;
  onAssistantStart?: (responseId: string) => void;
  onTranscriptDelta?: (responseId: string, delta: string, isFiller: boolean) => void;
  onAssistantDone?: (responseId: string, status: string, reason: string | undefined, transcript: string, hasFunctionCalls: boolean) => void;
  onToolCall?: (call: { callId: string; name: string; argumentsJson: string }) => Promise<string>;
  onCaptionUpdate?: (cap: CaptionState) => void;
  onLatency?: (commitToAudioMs: number) => void;
  onError?: (msg: string) => void;
  onClose?: (reason?: string) => void;
}

function floatToInt16Bytes(samples: Float32Array): ArrayBuffer {
  const buf = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}

function decodePcm16Base64(b64: string): Float32Array {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = Math.floor(len / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

function flattenTools(tools?: OpenAiTool[]) {
  if (!tools?.length) return [];
  return tools.map((t) => ({
    type: 'function',
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters,
  }));
}

interface ScheduledNode {
  src: AudioBufferSourceNode;
  chunkIndex: number;
}

export class DuplexClient {
  private cb: DuplexCallbacks;
  private ws: WebSocket | null = null;
  private closed = false;
  private muted = false;
  private readyToStream = false;
  private state: DuplexState = 'connecting';

  // capture + caller utterance ring buffer for native waveform clips
  private inCtx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private worklet: AudioWorkletNode | null = null;
  private inBuf: number[] = [];
  private preroll: Float32Array[] = [];
  private uttChunks: Float32Array[] = [];
  private uttSamples = 0;
  private capturingUtt = false;
  private inLevel = 0;
  private unsubIn: (() => void) | null = null;

  // playout + synced live captions
  private outCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private levelBuf = new Float32Array(1024);
  private sinkId = '';
  private nextPlayAt = 0;
  private scheduled: ScheduledNode[] = [];
  private unsubOut: (() => void) | null = null;

  // caption state (matches Parley Speaker's CaptionState for seamless Spotify-style highlight)
  private captionOwner: string | null = null;
  private captionChunks: string[] = [];
  private activeChunkIndex = -1;
  private currentSentenceIdx = -1;

  // response tracking
  private activeResponseId: string | null = null;
  private serverResponding = false;
  private responseTranscript = '';
  private callerTalking = false;
  private lastCommitMs = 0;
  private turnFirstAudioReported = false;
  private silentFrameB64: string;

  constructor(cb: DuplexCallbacks) {
    this.cb = cb;
    this.silentFrameB64 = toBase64(new ArrayBuffer(CHUNK_SAMPLES * 2));
  }

  private setState(s: DuplexState) {
    if (this.state === s) return;
    this.state = s;
    this.cb.onState?.(s);
  }

  private emitCaptions() {
    this.cb.onCaptionUpdate?.({
      owner: this.captionOwner,
      chunks: [...this.captionChunks],
      activeIndex: this.activeChunkIndex,
      speaking: this.scheduled.length > 0,
    });
  }

  /** Bind the live caption highlight tracker to the current assistant message id. */
  setCaptionOwner(msgId: string | null, resetChunks = true) {
    this.captionOwner = msgId;
    if (resetChunks) {
      this.captionChunks = [];
      this.activeChunkIndex = -1;
      this.currentSentenceIdx = -1;
    }
    this.emitCaptions();
  }

  inputLevel(): number {
    return this.muted ? 0 : this.inLevel;
  }

  outputLevel(): number {
    if (!this.analyser || this.scheduled.length === 0) return 0;
    this.analyser.getFloatTimeDomainData(this.levelBuf);
    let s = 0;
    for (let i = 0; i < this.levelBuf.length; i++) s += this.levelBuf[i] * this.levelBuf[i];
    return Math.min(1, Math.sqrt(s / this.levelBuf.length) * 4);
  }

  get speaking(): boolean {
    return this.scheduled.length > 0;
  }

  async start() {
    this.closed = false;
    this.setState('connecting');
    await this.initOutput();
    await this.initMic();
    if (this.closed) return;

    this.unsubIn = onInputChange(() => {
      if (!this.closed) void this.reopenMic();
    });
    this.unsubOut = onOutputChange(() => {
      if (!this.closed) void this.rebindOutput();
    });

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}/proxy/realtime`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onmessage = (ev) => {
      if (this.closed || typeof ev.data !== 'string') return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.handleEvent(msg);
    };

    ws.onerror = () => {
      if (this.closed) return;
      this.setState('error');
      this.cb.onError?.('Full-Duplex WebSocket connection failed. Is the Fish Duplex server running?');
    };

    ws.onclose = (ev) => {
      if (this.closed) return;
      this.readyToStream = false;
      this.flushOutput();
      if (this.state !== 'error') {
        this.setState('error');
        this.cb.onError?.(ev.reason || 'Full-Duplex connection closed.');
      }
      this.cb.onClose?.(ev.reason);
    };
  }

  private sendJson(payload: Record<string, unknown>) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  updateSession(opts: { instructions?: string; tools?: OpenAiTool[]; voice?: string }) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const session: Record<string, unknown> = { type: 'realtime' };
    if (opts.instructions !== undefined) session.instructions = opts.instructions;
    if (opts.tools !== undefined) session.tools = flattenTools(opts.tools);
    if (opts.voice !== undefined) {
      session.audio = { output: { voice: opts.voice } };
    }
    this.sendJson({ type: 'session.update', session });
  }

  setMuted(m: boolean) {
    this.muted = m;
    if (m) {
      this.inLevel = 0;
      this.capturingUtt = false;
      this.uttChunks = [];
      this.uttSamples = 0;
      if (this.state === 'listening' || this.state === 'hearing') this.setState('paused');
    } else {
      if (this.state === 'paused') {
        this.setState(this.scheduled.length > 0 ? 'speaking' : 'listening');
      }
    }
  }

  interrupt() {
    this.flushOutput();
    this.serverResponding = false;
    this.sendJson({ type: 'response.cancel' });
    this.setState(this.muted ? 'paused' : 'listening');
  }

  private buildCallerClip(): Clip | null {
    if (this.uttSamples < DUPLEX_RATE * 0.2) {
      this.uttChunks = [];
      this.uttSamples = 0;
      this.capturingUtt = false;
      return null;
    }
    const merged = new Float32Array(this.uttSamples);
    let o = 0;
    for (const c of this.uttChunks) {
      const n = Math.min(c.length, merged.length - o);
      merged.set(c.subarray(0, n), o);
      o += n;
    }
    this.uttChunks = [];
    this.uttSamples = 0;
    this.capturingUtt = false;
    // Trim trailing ~500 ms of ATD pause silence (keep 150 ms natural tail)
    const trimEnd = Math.max(Math.floor(DUPLEX_RATE * 0.35), merged.length - Math.floor(DUPLEX_RATE * 0.45));
    return makeClip(merged.subarray(0, trimEnd), DUPLEX_RATE, 16000);
  }

  private handleEvent(ev: Record<string, unknown>) {
    const type = String(ev.type || '');

    if (type === 'session.created') {
      this.sendJson({
        type: 'session.update',
        session: {
          type: 'realtime',
          instructions: this.cb.instructions,
          tools: flattenTools(this.cb.tools),
          audio: {
            input: { format: { type: 'audio/pcm', rate: DUPLEX_RATE } },
            output: {
              format: { type: 'audio/pcm', rate: DUPLEX_RATE },
              ...(this.cb.voice ? { voice: this.cb.voice } : {}),
            },
          },
        },
      });
      if (this.cb.seedHistory?.length) {
        for (const m of this.cb.seedHistory.slice(-12)) {
          if (!m.text.trim()) continue;
          this.sendJson({
            type: 'conversation.item.create',
            item: {
              type: 'message',
              role: m.role,
              content: [{ type: m.role === 'user' ? 'input_text' : 'text', text: m.text }],
            },
          });
        }
      }
      return;
    }

    if (type === 'session.updated') {
      if (!this.readyToStream) {
        this.readyToStream = true;
        this.setState(this.muted ? 'paused' : 'listening');
      }
      return;
    }

    if (type === 'input_audio_buffer.speech_started') {
      // Instant full-duplex barge-in: cut local playout immediately and start capturing caller clip
      this.callerTalking = true;
      this.flushOutput();
      this.serverResponding = false;
      this.capturingUtt = true;
      this.uttChunks = [...this.preroll];
      this.uttSamples = this.uttChunks.reduce((a, c) => a + c.length, 0);
      this.setState('hearing');
      this.cb.onUserSpeechStart?.(String(ev.item_id || ''));
      return;
    }

    if (type === 'input_audio_buffer.speech_stopped') {
      this.callerTalking = false;
      this.setState('thinking');
      return;
    }

    if (type === 'input_audio_buffer.committed') {
      this.callerTalking = false;
      this.lastCommitMs = performance.now();
      this.turnFirstAudioReported = false;
      const clip = this.buildCallerClip();
      this.setState('thinking');
      this.cb.onUserTurnCommitted?.(String(ev.item_id || ''), clip);
      return;
    }

    if (type === 'response.created') {
      const resp = (ev.response as Record<string, unknown> | undefined) ?? {};
      const rid = String(resp.id || `resp_${Date.now()}`);
      this.activeResponseId = rid;
      this.serverResponding = true;
      this.responseTranscript = '';
      this.cb.onAssistantStart?.(rid);
      if (this.scheduled.length === 0 && !this.callerTalking) {
        this.setState('thinking');
      }
      return;
    }

    if (type === 'response.output_audio_transcript.delta') {
      const rid = String(ev.response_id || this.activeResponseId || '');
      const delta = String(ev.delta || '');
      const clean = delta.trim();
      if (clean) {
        const filler = isHoldingPhrase(clean);
        if (!filler) {
          this.responseTranscript += (this.responseTranscript ? ' ' : '') + clean;
          const display = clean.replace(/\[[a-z0-9 ,'-]{2,48}\]/gi, '').replace(/\s+/g, ' ').trim();
          if (display) {
            this.currentSentenceIdx = this.captionChunks.length;
            this.captionChunks.push(display);
            this.emitCaptions();
          }
        }
        this.cb.onTranscriptDelta?.(rid, clean, filler);
      }
      return;
    }

    if (type === 'response.output_audio.delta') {
      const b64 = String(ev.delta || '');
      if (b64) {
        if (!this.turnFirstAudioReported && this.lastCommitMs > 0) {
          this.turnFirstAudioReported = true;
          this.cb.onLatency?.(Math.max(0, Math.round(performance.now() - this.lastCommitMs)));
        }
        this.schedulePcm(b64, this.currentSentenceIdx);
        this.setState('speaking');
      }
      return;
    }

    if (type === 'response.function_call_arguments.done') {
      const callId = String(ev.call_id || '');
      const name = String(ev.name || '');
      const argumentsJson = String(ev.arguments || '{}');
      if (callId && name && this.cb.onToolCall) {
        if (this.scheduled.length === 0 && !this.callerTalking) {
          this.setState('thinking');
        }
        void this.cb
          .onToolCall({ callId, name, argumentsJson })
          .then((output) => {
            if (this.closed) return;
            this.sendJson({
              type: 'conversation.item.create',
              item: {
                type: 'function_call_output',
                call_id: callId,
                output,
              },
            });
          })
          .catch((err) => {
            if (this.closed) return;
            this.sendJson({
              type: 'conversation.item.create',
              item: {
                type: 'function_call_output',
                call_id: callId,
                output: `Tool error: ${(err as Error).message}`,
              },
            });
          });
      }
      return;
    }

    if (type === 'response.done') {
      const resp = (ev.response as Record<string, unknown> | undefined) ?? {};
      const rid = String(resp.id || this.activeResponseId || '');
      const status = String(resp.status || 'completed');
      const details = (resp.status_details as Record<string, unknown> | undefined) ?? {};
      const reason = typeof details.reason === 'string' ? details.reason : undefined;
      const outputItems = Array.isArray(resp.output) ? (resp.output as Record<string, unknown>[]) : [];
      const hasFunctionCalls = outputItems.some((it) => it?.type === 'function_call');
      this.serverResponding = false;
      this.cb.onAssistantDone?.(rid, status, reason, this.responseTranscript, hasFunctionCalls);
      if (status !== 'completed') {
        this.flushOutput();
      }
      if (this.scheduled.length === 0 && !this.callerTalking) {
        this.activeChunkIndex = this.captionChunks.length;
        this.emitCaptions();
        this.setState(this.muted ? 'paused' : 'listening');
      }
      return;
    }

    if (type === 'error') {
      const err = (ev.error as Record<string, unknown> | undefined) ?? {};
      const msg = String(err.message || 'Full-Duplex server error');
      this.cb.onError?.(msg);
    }
  }

  // ---------- Audio Input ----------
  private async initMic() {
    const base: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    };
    const id = await effectiveInput();
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: id ? { ...base, deviceId: { exact: id } } : base,
      });
    } catch (e) {
      if (!id) throw e;
      stream = await navigator.mediaDevices.getUserMedia({ audio: base });
    }
    if (this.closed) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.stream = stream;

    try {
      this.inCtx = new AudioContext({ sinkId: { type: 'none' } } as unknown as AudioContextOptions);
    } catch {
      this.inCtx = new AudioContext();
    }
    if (this.inCtx.state === 'suspended') void this.inCtx.resume().catch(() => {});

    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'text/javascript' }));
    await this.inCtx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    if (this.closed) {
      this.teardownMic();
      return;
    }

    const src = this.inCtx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(this.inCtx, 'duplex-capture');
    const sink = this.inCtx.createGain();
    sink.gain.value = 0;
    src.connect(node);
    node.connect(sink).connect(this.inCtx.destination);
    node.port.onmessage = (e: MessageEvent<Float32Array>) => this.onMicFrame(e.data);
    this.worklet = node;
    this.cb.onDevice?.(stream.getAudioTracks()[0]?.label ?? '');
  }

  private async reopenMic() {
    this.teardownMic();
    try {
      await this.initMic();
    } catch (e) {
      this.cb.onError?.(`Microphone switch failed: ${(e as Error).message}`);
    }
  }

  private teardownMic() {
    this.worklet?.port.close();
    this.worklet?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.inCtx?.close().catch(() => {});
    this.worklet = null;
    this.stream = null;
    this.inCtx = null;
    this.inBuf = [];
    this.preroll = [];
    this.uttChunks = [];
    this.uttSamples = 0;
    this.capturingUtt = false;
  }

  private onMicFrame(frame: Float32Array) {
    if (this.closed || !this.inCtx) return;
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    this.inLevel = Math.min(1, Math.sqrt(sum / frame.length) * 10);

    if (!this.readyToStream || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const pcm24 = resample(frame, this.inCtx.sampleRate, DUPLEX_RATE);
    for (let i = 0; i < pcm24.length; i++) this.inBuf.push(pcm24[i]);

    while (this.inBuf.length >= CHUNK_SAMPLES) {
      const slice = this.inBuf.splice(0, CHUNK_SAMPLES);
      if (this.muted) {
        // Keep feeding silence frames so fish_duplex's session clock & playout stay alive while muted
        this.sendJson({ type: 'input_audio_buffer.append', audio: this.silentFrameB64 });
      } else {
        const f32 = new Float32Array(slice);
        this.preroll.push(f32);
        if (this.preroll.length > PREROLL_CHUNKS) this.preroll.shift();
        if (this.capturingUtt && this.uttSamples < MAX_UTTERANCE_SAMPLES) {
          this.uttChunks.push(f32);
          this.uttSamples += f32.length;
        }
        const b64 = toBase64(floatToInt16Bytes(f32));
        this.sendJson({ type: 'input_audio_buffer.append', audio: b64 });
      }
    }
  }

  // ---------- Audio Output ----------
  private async initOutput() {
    this.sinkId = await effectiveOutput();
    this.createOutCtx();
  }

  private createOutCtx() {
    let ctx: AudioContext;
    try {
      ctx = new AudioContext(this.sinkId ? ({ sinkId: this.sinkId } as AudioContextOptions) : undefined);
    } catch {
      ctx = new AudioContext();
    }
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.connect(ctx.destination);
    this.outCtx = ctx;
    this.analyser = analyser;
    this.nextPlayAt = 0;
  }

  private async rebindOutput() {
    this.sinkId = await effectiveOutput();
    const old = this.outCtx;
    this.flushOutput();
    this.createOutCtx();
    void old?.close().catch(() => {});
  }

  private schedulePcm(b64: string, chunkIndex: number) {
    if (!this.outCtx || !this.analyser) this.createOutCtx();
    const ctx = this.outCtx!;
    if (ctx.state !== 'running') void ctx.resume().catch(() => {});
    const samples = decodePcm16Base64(b64);
    if (!samples.length) return;
    const buf = ctx.createBuffer(1, samples.length, DUPLEX_RATE);
    buf.getChannelData(0).set(samples);

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.analyser!);
    const now = ctx.currentTime;
    const when = this.nextPlayAt > now + 0.005 ? this.nextPlayAt : now + 0.03;
    this.nextPlayAt = when + buf.duration;
    const entry: ScheduledNode = { src, chunkIndex };
    const wasEmpty = this.scheduled.length === 0;
    this.scheduled.push(entry);
    if (wasEmpty && chunkIndex >= 0) {
      this.activeChunkIndex = chunkIndex;
      this.emitCaptions();
    }
    src.onended = () => {
      const idx = this.scheduled.indexOf(entry);
      if (idx !== -1) this.scheduled.splice(idx, 1);
      const next = this.scheduled[0];
      if (next) {
        if (next.chunkIndex >= 0 && next.chunkIndex !== this.activeChunkIndex) {
          this.activeChunkIndex = next.chunkIndex;
          this.emitCaptions();
        }
      } else {
        this.nextPlayAt = 0;
        if (!this.callerTalking && !this.closed) {
          if (this.serverResponding) {
            this.setState('thinking');
          } else {
            this.activeChunkIndex = this.captionChunks.length;
            this.emitCaptions();
            this.setState(this.muted ? 'paused' : 'listening');
          }
        }
      }
    };
    src.start(when);
  }

  flushOutput() {
    for (const entry of this.scheduled) {
      entry.src.onended = null;
      try { entry.src.stop(); } catch { /* already stopped */ }
      try { entry.src.disconnect(); } catch { /* ignore */ }
    }
    this.scheduled = [];
    this.nextPlayAt = 0;
    this.emitCaptions();
  }

  close() {
    this.closed = true;
    this.readyToStream = false;
    this.unsubIn?.();
    this.unsubIn = null;
    this.unsubOut?.();
    this.unsubOut = null;
    this.teardownMic();
    this.flushOutput();
    void this.outCtx?.close().catch(() => {});
    this.outCtx = null;
    this.analyser = null;
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }
}
