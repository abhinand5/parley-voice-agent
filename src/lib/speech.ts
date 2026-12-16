// Streaming text → speech: sentence chunking, markdown cleanup and a gapless playback queue.
import { isLatinLang, splitByLanguage } from './lang';
import { effectiveOutput, onOutputChange } from './devices';

const NO_TTS_TAG = '<no_tts>';

/**
 * Remove `<no_tts>…</no_tts>` spans (shown on screen, never spoken — e.g. romanizations).
 * While streaming, text from an unclosed `<no_tts>` (or a half-arrived tag) onwards is held
 * back, so the result only ever grows as more tokens arrive.
 */
export function stripNoTts(s: string): string {
  let t = s.replace(/<no_tts>[\s\S]*?<\/no_tts>/gi, '');
  const open = t.toLowerCase().indexOf(NO_TTS_TAG);
  if (open !== -1) t = t.slice(0, open);
  const lt = t.lastIndexOf('<');
  if (lt !== -1 && lt >= t.length - NO_TTS_TAG.length && NO_TTS_TAG.startsWith(t.slice(lt).toLowerCase())) t = t.slice(0, lt);
  return t;
}

const NON_LATIN_CHAR = /[Ͱ-ϿЀ-ӿ֐-ۿऀ-෿฀-๿぀-ヿ一-鿿가-힯]/;

/**
 * Safety net for models that skip <no_tts>: a Latin-only parenthetical right after
 * native-script text — "வணக்கம் (Vanakkam - Hello)" — is a romanization/gloss, so don't speak it.
 */
function dropRomanizations(s: string): string {
  return s.replace(/\s*\(([^()]{1,160})\)/g, (m, inner: string, offset: number) => {
    if (NON_LATIN_CHAR.test(inner)) return m;
    // the character right before the parenthesis (ignoring spaces/punctuation) must be native script
    const before = s.slice(0, offset).replace(/[\s.!?,।:;"'”’\-–—]+$/, '');
    return NON_LATIN_CHAR.test(before.slice(-1)) ? ' ' : m;
  });
}

/** Turn markdown-ish LLM output into something pleasant to hear. */
export function cleanForSpeech(s: string, keepTags: boolean): string {
  let t = dropRomanizations(s.replace(/<no_tts>[\s\S]*?<\/no_tts>/gi, ' '))
    .replace(/<[^>]+>/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'link')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+•]\s+/gm, '')
    .replace(/^\s*\|?[\s:-]*\|[\s|:-]*$/gm, '')
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([^\n]*?\S)\1/g, '$2')
    .replace(/\$\$?([^$]+)\$\$?/g, '$1')
    .replace(/[|*#~]/g, ' ')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s*—\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!keepTags) t = t.replace(/\[[a-z0-9 ,'-]{2,48}\]/gi, '').replace(/\s+/g, ' ').trim();
  return t;
}

const BOUNDARY = /[.!?…।]+["'”’)\]]*(?=\s)|[;:](?=\s)|\n+/g;
const FIRST_BOUNDARY = /[.!?…।]+["'”’)\]]*(?=\s)|[,;:](?=\s)|\s[—–]\s|\n+/g;

/**
 * Accumulates streamed text and yields speakable chunks as soon as a sentence completes.
 * The first chunk is kept short for low latency; later chunks are merged for better prosody.
 * Fenced code blocks are skipped entirely.
 */
export class SentenceChunker {
  private buf = '';
  private inCode = false;
  private count = 0;

  push(delta: string): string[] {
    this.buf += delta;
    return this.drain(false);
  }

  flush(): string[] {
    return this.drain(true);
  }

  private drain(final: boolean): string[] {
    const out: string[] = [];
    for (let guard = 0; guard < 1000; guard++) {
      if (this.inCode) {
        const close = this.buf.indexOf('```');
        if (close === -1) {
          if (final) this.buf = '';
          break;
        }
        const eol = this.buf.indexOf('\n', close);
        this.buf = eol === -1 ? this.buf.slice(close + 3) : this.buf.slice(eol + 1);
        this.inCode = false;
        continue;
      }
      const fence = this.buf.indexOf('```');
      const seg = fence >= 0 ? this.buf.slice(0, fence) : this.buf;
      const minLen = this.count === 0 ? 12 : this.count === 1 ? 30 : 50;
      const maxLen = this.count <= 1 ? 135 : 180;
      let cut = -1;
      // First chunk: also break at a comma/dash — synthesis time grows with length,
      // so a short opening clause gets audio playing ~0.8s sooner.
      const re = this.count === 0 ? FIRST_BOUNDARY : BOUNDARY;
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(seg))) {
        const end = m.index + m[0].length;
        // Never split inside an inline prosody tag like [softly, amused]
        const before = seg.slice(0, end);
        const inTag = before.lastIndexOf('[') > before.lastIndexOf(']');
        if (!inTag && before.trim().length >= minLen) { cut = end; break; }
        if (m[0].length === 0) re.lastIndex++;
      }
      // long run-on sentence: break at a comma or space before it causes a synthesis stall
      if (cut === -1 && seg.length > maxLen) {
        const target = maxLen - 15;
        const c = Math.max(seg.lastIndexOf(', ', target), seg.lastIndexOf('; ', target), seg.lastIndexOf(' ', target));
        if (c > 35) cut = c + 1;
      }
      if (cut !== -1) {
        this.emit(out, seg.slice(0, cut));
        this.buf = this.buf.slice(cut);
        continue;
      }
      if (fence >= 0) {
        this.emit(out, seg);
        this.buf = this.buf.slice(fence + 3);
        this.inCode = true;
        continue;
      }
      if (final) {
        this.emit(out, seg);
        this.buf = '';
      }
      break;
    }
    return out;
  }

  private emit(out: string[], text: string) {
    if (text.trim()) {
      out.push(text);
      this.count++;
    }
  }
}

export interface SpeakOptions {
  model: string;
  voice?: string;
  /** language code, or 'auto' to detect per sentence */
  language?: string;
  keepTags: boolean;
  /** languages `model` can speak; null = any */
  primaryLangs?: string[] | null;
  /** model used for languages outside primaryLangs (e.g. OmniVoice for Tamil) */
  fallbackModel?: string;
  /** voice to use when falling back to fallbackModel (e.g. 'default' when primary uses a built-in voice id) */
  fallbackVoice?: string;
  /** true when the audio.cpp model is configured with mode="streaming" (SSE int16le PCM) */
  streaming?: boolean;
  /** PCM sample rate for streaming mode (44100 for Fish/ZONOS3, 24000 for others) */
  sampleRate?: number;
}

/**
 * Trim excess leading/trailing dead air (< -42 dB) from TTS chunks with a 5 ms click-free fade.
 * Never dynamically normalizes per chunk — preserves natural whispers, sighs, and soft inflection.
 * An optional constant `fixedGain` (e.g. 1.8x for Kokoro) applies uniform gain across the whole model.
 */
function trimSilence(ctx: BaseAudioContext, buf: AudioBuffer, fixedGain = 1): AudioBuffer {
  const sr = buf.sampleRate;
  const ch = buf.getChannelData(0);
  const len = ch.length;
  const thresh = 0.003; // ~ -50 dB (preserves soft initial consonants like S/F/H/Th)
  let start = 0;
  while (start < len && Math.abs(ch[start]) < thresh) start++;
  let end = len - 1;
  while (end > start && Math.abs(ch[end]) < thresh) end--;
  if (end <= start) return buf;
  const leadPad = Math.round(sr * 0.045);
  const trailPad = Math.round(sr * 0.04);
  const s = Math.max(0, start - leadPad);
  const e = Math.min(len, end + 1 + trailPad);
  const newLen = e - s;
  let gain = fixedGain;
  if (gain > 1) {
    let peak = 0;
    for (let i = s; i < e; i++) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
    if (peak * gain > 0.95) gain = 0.95 / peak;
  }
  if (gain === 1 && newLen >= len - Math.round(sr * 0.04)) return buf;
  const out = ctx.createBuffer(buf.numberOfChannels, newLen, sr);
  const fade = Math.min(Math.round(sr * 0.005), Math.floor(newLen / 4));
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const src = buf.getChannelData(c);
    const dst = out.getChannelData(c);
    if (gain === 1) {
      dst.set(src.subarray(s, e));
    } else {
      for (let i = 0; i < newLen; i++) dst[i] = src[s + i] * gain;
    }
    for (let i = 0; i < fade; i++) {
      const g = i / fade;
      dst[i] *= g;
      dst[newLen - 1 - i] *= g;
    }
  }
  return out;
}

interface QueueItem {
  text: string;
  chunkIndex: number;
  /** Either a pre-decoded AudioBuffer promise (offline/cached) or a streaming SSE runner */
  audio?: Promise<AudioBuffer | null>;
  stream?: (onReady: (buf: AudioBuffer) => void, onDone: (full: AudioBuffer | null) => void) => Promise<void>;
  displayLine?: string;
  sig?: string;
}

/** Decode base64 int16le mono PCM delta from audio.cpp SSE into Float32Array. */
function decodePcm16Base64(b64: string): Float32Array {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = Math.floor(len / 2);
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

export interface CaptionState {
  owner: string | null;
  chunks: string[];
  /** index of the currently playing chunk (-1 before audio starts, chunks.length once finished) */
  activeIndex: number;
  speaking: boolean;
}

type Listener = () => void;

interface Playing {
  src: AudioBufferSourceNode;
  buf: AudioBuffer;
  chunkIndex: number;
  /** ctx.currentTime when playback (re)started, and the buffer offset it started from */
  startedAt: number;
  offset: number;
  resolve: () => void;
}

/**
 * Sequential TTS player. Synthesis of the next chunk overlaps playback of the current one.
 * Survives output-device switches (headphones in/out): the output context is rebuilt on
 * `devicechange` and the current sentence resumes where it was.
 */
export class Speaker {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  /** decoding lives in its own context so rebuilding the output never breaks pending decodes */
  private decoder: OfflineAudioContext | null = null;
  private queue: QueueItem[] = [];
  private current: Playing | null = null;
  private deviceWatch = false;
  /** output device in use ('' = system default) */
  private sinkId = '';

  constructor() {
    // user picked a different speaker/headphones → re-route (mid-sentence if needed)
    onOutputChange(() => void this.rebindOutput());
  }
  private epoch = 0;
  private abort = new AbortController();
  private synthChain: Promise<unknown> = Promise.resolve();
  private listeners = new Set<Listener>();
  private levelBuf = new Float32Array(1024);
  speaking = false;
  /** id of the message currently being spoken */
  owner: string | null = null;
  /** language of the last spoken run, used for sentences with no clear signal */
  private lastLang = 'en';
  onError: (msg: string) => void = () => {};

  private ensureCtx() {
    if (!this.ctx) this.createOutput();
    if (this.ctx!.state !== 'running') void this.ctx!.resume().catch(() => {});
    if (!this.deviceWatch && navigator.mediaDevices?.addEventListener) {
      this.deviceWatch = true;
      // a new default output (headphones plugged/unplugged, Bluetooth connect) → rebind
      navigator.mediaDevices.addEventListener('devicechange', () => void this.rebindOutput());
    }
    return this.ctx!;
  }

  private createOutput() {
    let ctx: AudioContext;
    try {
      ctx = new AudioContext(this.sinkId ? ({ sinkId: this.sinkId } as AudioContextOptions) : undefined);
    } catch {
      ctx = new AudioContext();
    }
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.connect(ctx.destination);
    // the OS can suspend/interrupt the context during device changes; resume if we're mid-speech
    ctx.onstatechange = () => {
      if (ctx === this.ctx && ctx.state !== 'running' && ctx.state !== 'closed' && this.speaking) void ctx.resume().catch(() => {});
    };
    this.ctx = ctx;
    this.analyser = analyser;
  }

  private decodeCtx() {
    this.decoder ??= new OfflineAudioContext(1, 1, 24000);
    return this.decoder;
  }

  /**
   * Re-route output to the preferred device (or the system default if it's unplugged),
   * continuing the current sentence. Runs on preference changes and device plug/unplug.
   */
  /** Output device currently used ('' = system default), for the status readout. */
  get outputDevice() {
    return this.sinkId;
  }

  /** Short two-note chime on the current output, to check what you can hear. */
  testTone() {
    const ctx = this.ensureCtx();
    const t = ctx.currentTime + 0.05;
    [660, 880].forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0, t + i * 0.18);
      g.gain.linearRampToValueAtTime(0.25, t + i * 0.18 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.18 + 0.3);
      o.connect(g).connect(this.analyser!);
      o.start(t + i * 0.18);
      o.stop(t + i * 0.18 + 0.32);
    });
  }

  /** Gentle descending two-note chime when ending voice mode hands-free. */
  endTone() {
    const ctx = this.ensureCtx();
    const t = ctx.currentTime + 0.02;
    [660, 440].forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0, t + i * 0.13);
      g.gain.linearRampToValueAtTime(0.2, t + i * 0.13 + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.13 + 0.22);
      o.connect(g).connect(this.analyser!);
      o.start(t + i * 0.13);
      o.stop(t + i * 0.13 + 0.24);
    });
  }

  private nextPlayAt = 0;
  private scheduled: Playing[] = [];
  private pumping = false;
  private outputGate: Promise<{ switched?: boolean }> | null = null;
  private prewarmedAt = 0;
  private lastAudioEndMs = 0;
  private captionChunks: string[] = [];
  private activeChunkIndex = -1;
  private captionSnap: CaptionState = { owner: null, chunks: [], activeIndex: -1, speaking: false };
  private replayCache = new Map<string, { sig: string; expected: number; chunks: ({ line: string; buf: AudioBuffer } | null)[] }>();

  private updateCaptionSnap() {
    this.captionSnap = {
      owner: this.owner,
      chunks: [...this.captionChunks],
      activeIndex: this.activeChunkIndex,
      speaking: this.speaking,
    };
  }

  /** Audio-synced live CC snapshot for Spotify-style line highlighting. */
  get captionState(): CaptionState {
    return this.captionSnap;
  }

  /**
   * Hold playback until an in-flight Bluetooth A2DP profile switch finishes, and immediately
   * pre-warm the newly switched 48 kHz AAC DAC in parallel while ASR/LLM/TTS are still running
   * so syllable #1 plays with zero wake-up delay and zero clipped consonants.
   */
  setOutputGate(gate: Promise<{ switched?: boolean }> | null) {
    this.outputGate = gate;
    if (!gate) return;
    const epoch = this.epoch;
    void gate.then((res) => {
      if (epoch !== this.epoch) return;
      if (res?.switched) {
        if (this.ctx && this.scheduled.length === 0) {
          const old = this.ctx;
          this.ctx = null;
          this.nextPlayAt = 0;
          void old.close().catch(() => {});
        }
        // Wake & hold the SRS-XB13 A2DP DAC open right now while Qwen4/Fish are still generating
        this.scheduleWakePreroll(650, false);
        this.prewarmedAt = performance.now();
      }
    }).catch(() => {});
  }

  /**
   * Play a short, inaudible (-90 dB) wake-up buffer to open PipeWire + Bluetooth A2DP DACs
   * before syllable #1 starts, preventing clipped initial consonants ("Socratic" -> "cratic").
   */
  private scheduleWakePreroll(ms: number, advanceClock = true) {
    const ctx = this.ensureCtx();
    const n = Math.max(1, Math.round((ctx.sampleRate * ms) / 1000));
    const buf = ctx.createBuffer(1, n, ctx.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < n; i++) ch[i] = (i & 1 ? 1 : -1) * 3e-5; // -90 dB inaudible wake signal
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.analyser!);
    const when = Math.max(ctx.currentTime + 0.008, this.nextPlayAt);
    if (advanceClock) this.nextPlayAt = when + buf.duration;
    src.start(when);
  }

  private async rebindOutput() {
    this.sinkId = await effectiveOutput();
    this.notify();
    const old = this.ctx;
    if (!old) return; // created lazily with the right sink on next use
    const cur = this.current;
    const played = cur ? Math.max(0, old.currentTime - cur.startedAt + cur.offset) : 0;
    for (const p of this.scheduled) {
      p.src.onended = null;
      try { p.src.stop(); } catch { /* already stopped */ }
    }
    const pending = this.scheduled.slice(1);
    this.scheduled = [];
    this.nextPlayAt = 0;
    this.createOutput();
    void old.close().catch(() => {});
    if (cur) {
      if (played < cur.buf.duration - 0.05) this.startSource(cur.buf, played, cur.resolve, cur.chunkIndex);
      else { this.current = null; cur.resolve(); }
    }
    for (const p of pending) this.startSource(p.buf, 0, p.resolve, p.chunkIndex);
  }

  private startSource(buf: AudioBuffer, offset: number, resolve: () => void, chunkIndex = -1) {
    const ctx = this.ctx!;
    if (ctx.state !== 'running') void ctx.resume().catch(() => {});
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.analyser!);
    const now = ctx.currentTime;
    const when = offset > 0 ? now : Math.max(now + 0.005, this.nextPlayAt);
    const dur = Math.max(0.01, buf.duration - offset);
    this.nextPlayAt = when + dur;
    const entry: Playing = { src, buf, chunkIndex, startedAt: when, offset, resolve };
    this.scheduled.push(entry);
    if (!this.current) {
      this.current = entry;
      this.activeChunkIndex = chunkIndex;
      this.notify();
    }
    src.onended = () => {
      const idx = this.scheduled.indexOf(entry);
      if (idx !== -1) this.scheduled.splice(idx, 1);
      this.current = this.scheduled[0] ?? null;
      if (this.current) {
        this.activeChunkIndex = this.current.chunkIndex;
        this.notify();
      }
      resolve();
      if (this.scheduled.length === 0 && this.queue.length === 0 && !this.pumping) {
        this.speaking = false;
        this.nextPlayAt = 0;
        this.activeChunkIndex = this.captionChunks.length;
        this.lastAudioEndMs = performance.now();
        this.notify();
      }
    };
    src.start(when, offset);
  }

  subscribe(l: Listener) {
    this.listeners.add(l);
    return () => { this.listeners.delete(l); };
  }
  private notify() {
    this.updateCaptionSnap();
    this.listeners.forEach((l) => l());
  }

  get busy() {
    return this.speaking || this.queue.length > 0 || this.scheduled.length > 0;
  }

  /** Current output level 0..1 (for visualisations). */
  level(): number {
    if (!this.analyser || !this.speaking) return 0;
    this.analyser.getFloatTimeDomainData(this.levelBuf);
    let s = 0;
    for (let i = 0; i < this.levelBuf.length; i++) s += this.levelBuf[i] ** 2;
    return Math.min(1, Math.sqrt(s / this.levelBuf.length) * 4);
  }

  enqueue(text: string, opts: SpeakOptions, owner: string) {
    const clean = cleanForSpeech(text, opts.keepTags);
    if (!clean || !/[\p{L}\p{N}]/u.test(clean)) return;
    if (this.owner !== owner) {
      this.stop();
      this.owner = owner;
    }
    // bilingual replies: speak each run of sentences in its own language
    const runs = opts.language === 'auto' ? splitByLanguage(clean, this.lastLang) : [{ text: clean, lang: opts.language || 'en' }];
    for (const run of runs) {
      if (isLatinLang(run.lang)) this.lastLang = run.lang;
      const supported = !opts.primaryLangs || opts.primaryLangs.includes(run.lang);
      if (supported || !opts.fallbackModel) this.enqueueClean(run.text, { ...opts, language: run.lang });
      else this.enqueueClean(run.text, { ...opts, model: opts.fallbackModel, voice: opts.fallbackVoice ?? opts.voice, language: run.lang, keepTags: false, streaming: false });
    }
  }

  private enqueueClean(clean: string, opts: SpeakOptions) {
    this.ensureCtx();
    const decoder = this.decodeCtx();
    const epoch = this.epoch;
    const owner = this.owner;
    const signal = this.abort.signal;
    const sig = `${opts.model}|${opts.voice ?? ''}|${opts.language ?? ''}`;
    const displayLine = clean.replace(/\[[a-z0-9 ,'-]{2,48}\]/gi, '').replace(/\s+/g, ' ').trim() || clean;
    const chunkIndex = this.captionChunks.length;
    if (owner) {
      let entry = this.replayCache.get(owner);
      if (!entry || entry.sig !== sig) {
        entry = { sig, expected: 0, chunks: [] };
        this.replayCache.set(owner, entry);
        if (this.replayCache.size > 8) {
          const oldest = this.replayCache.keys().next().value;
          if (oldest) this.replayCache.delete(oldest);
        }
      }
      entry.expected = chunkIndex + 1;
    }

    if (opts.streaming) {
      const sampleRate = opts.sampleRate ?? 44100;
      const gain = opts.model === 'kokoro' ? 1.8 : 1;
      const streamRunner = async (onReady: (buf: AudioBuffer) => void, onDone: (full: AudioBuffer | null) => void) => {
        if (epoch !== this.epoch) return;
        const collected: Float32Array[] = [];
        let pending: Float32Array[] = [];
        let pendingSamples = 0;
        let started = false;
        const emitPending = () => {
          if (!pendingSamples) return;
          const merged = new Float32Array(pendingSamples);
          let o = 0;
          for (const a of pending) { merged.set(a, o); o += a.length; }
          pending = [];
          pendingSamples = 0;
          if (gain !== 1) for (let i = 0; i < merged.length; i++) merged[i] = Math.max(-0.95, Math.min(0.95, merged[i] * gain));
          const ctx = this.ensureCtx();
          const buf = ctx.createBuffer(1, merged.length, sampleRate);
          buf.getChannelData(0).set(merged);
          onReady(buf);
        };
        try {
          const res = await fetch('/proxy/tts/v1/audio/speech', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
            body: JSON.stringify({
              model: opts.model,
              input: clean,
              stream: true,
              response_format: 'pcm',
              ...(opts.voice ? { voice: opts.voice } : {}),
              ...(opts.language && opts.language !== 'en' && !opts.model.includes('turbo') ? { language: opts.language } : {}),
            }),
            signal,
          });
          if (!res.ok || !res.body) {
            const t = await res.text().catch(() => '');
            let msg = t;
            try { const j = JSON.parse(t); msg = j?.error?.message ?? j?.error ?? t; } catch { /* text */ }
            throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
          }
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          let sseBuf = '';
          // Pre-buffer ~140 ms (3 deltas) before playing so Vulkan dispatch jitter never clicks
          const initialSamples = Math.round(sampleRate * 0.14);
          // Batch subsequent deltas to ~93 ms (2 deltas) for smooth scheduling
          const stepSamples = Math.round(sampleRate * 0.09);
          for (;;) {
            const { value, done } = await reader.read();
            if (done || epoch !== this.epoch) break;
            sseBuf += value;
            let nl: number;
            while ((nl = sseBuf.indexOf('\n')) !== -1) {
              const line = sseBuf.slice(0, nl).trim();
              sseBuf = sseBuf.slice(nl + 1);
              if (!line.startsWith('data:')) continue;
              const data = line.slice(5).trim();
              if (data === '[DONE]') continue;
              let ev: { type?: string; audio?: string; error?: { message?: string } };
              try { ev = JSON.parse(data); } catch { continue; }
              if (ev.error) throw new Error(ev.error.message ?? 'Streaming TTS error');
              if (ev.type === 'speech.audio.delta' && ev.audio) {
                const pcm = decodePcm16Base64(ev.audio);
                collected.push(pcm);
                pending.push(pcm);
                pendingSamples += pcm.length;
                if (!started && pendingSamples >= initialSamples) {
                  started = true;
                  emitPending();
                } else if (started && pendingSamples >= stepSamples) {
                  emitPending();
                }
              }
            }
          }
          if (epoch === this.epoch) {
            emitPending();
            const totalLen = collected.reduce((a, c) => a + c.length, 0);
            if (totalLen > 0) {
              const full = new Float32Array(totalLen);
              let o = 0;
              for (const c of collected) { full.set(c, o); o += c.length; }
              if (gain !== 1) for (let i = 0; i < full.length; i++) full[i] = Math.max(-0.95, Math.min(0.95, full[i] * gain));
              const fullBuf = decoder.createBuffer(1, totalLen, sampleRate);
              fullBuf.getChannelData(0).set(full);
              onDone(trimSilence(decoder, fullBuf, 1));
            } else {
              onDone(null);
            }
          }
        } catch (e) {
          if (epoch === this.epoch && !signal.aborted) this.onError(`TTS failed: ${(e as Error).message}`);
          onDone(null);
        }
      };
      this.captionChunks.push(displayLine);
      this.queue.push({ text: clean, chunkIndex, stream: streamRunner, displayLine, sig });
      this.notify();
      if (!this.pumping) void this.pump();
      return;
    }

    const audio = (this.synthChain = this.synthChain.then(async () => {
      if (epoch !== this.epoch) return null;
      try {
        const res = await fetch('/proxy/tts/v1/audio/speech', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: opts.model,
            input: clean,
            ...(opts.voice ? { voice: opts.voice } : {}),
            // Turbo is English-only and takes no language option
            ...(opts.language && opts.language !== 'en' && !opts.model.includes('turbo') ? { language: opts.language } : {}),
          }),
          signal,
        });
        if (!res.ok) {
          const t = await res.text();
          let msg = t;
          try { const j = JSON.parse(t); msg = j?.error?.message ?? j?.error ?? t; } catch { /* text */ }
          throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
        }
        const decoded = await decoder.decodeAudioData(await res.arrayBuffer());
        // Kokoro outputs ~8 dB quieter globally; apply a fixed +5 dB gain to Kokoro only, leaving all other models untouched.
        const finalBuf = trimSilence(decoder, decoded, opts.model === 'kokoro' ? 1.8 : 1);
        if (owner) {
          const entry = this.replayCache.get(owner);
          if (entry && entry.sig === sig) entry.chunks[chunkIndex] = { line: displayLine, buf: finalBuf };
        }
        return finalBuf;
      } catch (e) {
        if (epoch === this.epoch && !signal.aborted) this.onError(`TTS failed: ${(e as Error).message}`);
        return null;
      }
    })) as Promise<AudioBuffer | null>;
    this.captionChunks.push(displayLine);
    this.queue.push({ text: clean, chunkIndex, audio });
    this.notify();
    if (!this.pumping) void this.pump();
  }

  /**
   * Instantly replay a previously synthesized message from RAM (0 ms TTS latency, identical voice take)
   * with live synced caption tracking. Returns false if not cached (or voice/model changed).
   */
  replayCached(owner: string, sig: string): boolean {
    const entry = this.replayCache.get(owner);
    if (!entry || entry.sig !== sig || entry.expected <= 0) return false;
    if (entry.chunks.length < entry.expected) return false;
    for (let i = 0; i < entry.expected; i++) if (!entry.chunks[i]) return false;
    this.stop();
    this.ensureCtx();
    this.owner = owner;
    for (let i = 0; i < entry.expected; i++) {
      const c = entry.chunks[i]!;
      this.captionChunks.push(c.line);
      this.queue.push({ text: c.line, chunkIndex: i, audio: Promise.resolve(c.buf) });
    }
    this.notify();
    void this.pump();
    return true;
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    const epoch = this.epoch;
    try {
      while (this.queue.length && epoch === this.epoch) {
        this.speaking = true;
        this.notify();
        const item = this.queue[0];
        this.queue.shift();

        const ensureOutputReady = async () => {
          let btSwitched = false;
          if (this.outputGate) {
            const gate = this.outputGate;
            this.outputGate = null;
            const res = await gate.catch(() => ({ switched: false }));
            if (epoch !== this.epoch) return false;
            btSwitched = !!res?.switched;
          }
          this.ensureCtx();
          // Wake Bluetooth/PipeWire DAC only if not already pre-warmed in parallel
          if (this.scheduled.length === 0) {
            const nowMs = performance.now();
            const recentlyWarmed = nowMs - this.prewarmedAt < 1800;
            const idleMs = nowMs - this.lastAudioEndMs;
            if (btSwitched && !recentlyWarmed) this.scheduleWakePreroll(320);
            else if (!recentlyWarmed && idleMs > 1500) this.scheduleWakePreroll(140);
          }
          return true;
        };

        if (item.stream) {
          if (this.outputGate) {
            const gate = this.outputGate;
            this.outputGate = null;
            await gate.catch(() => ({ switched: false }));
            if (epoch !== this.epoch) return;
          }
          let readyDone = false;
          const ownerAtStart = this.owner;
          await item.stream(
            (subBuf) => {
              if (epoch !== this.epoch) return;
              if (!readyDone) {
                readyDone = true;
                this.ensureCtx();
                if (this.scheduled.length === 0) {
                  const nowMs = performance.now();
                  const recentlyWarmed = nowMs - this.prewarmedAt < 1800;
                  if (!recentlyWarmed && nowMs - this.lastAudioEndMs > 1500) this.scheduleWakePreroll(120);
                }
              }
              void new Promise<void>((resolve) => this.startSource(subBuf, 0, resolve, item.chunkIndex));
            },
            (fullBuf) => {
              if (fullBuf && ownerAtStart && item.sig && item.displayLine) {
                const entry = this.replayCache.get(ownerAtStart);
                if (entry && entry.sig === item.sig) entry.chunks[item.chunkIndex] = { line: item.displayLine, buf: fullBuf };
              }
            },
          );
          if (epoch !== this.epoch) return;
          continue;
        }

        const buf = await item.audio;
        if (epoch !== this.epoch) return;
        if (!buf) continue;
        if (!(await ensureOutputReady())) return;
        // Schedule directly on the Web Audio clock while the previous chunk is still playing
        // so chunk-to-chunk transitions are sample-accurate with zero JS callback gap.
        void new Promise<void>((resolve) => this.startSource(buf, 0, resolve, item.chunkIndex));
      }
    } finally {
      this.pumping = false;
    }
    if (epoch === this.epoch) {
      if (this.queue.length > 0) {
        void this.pump();
      } else if (this.scheduled.length === 0) {
        this.speaking = false;
        this.nextPlayAt = 0;
        this.notify();
      }
    }
  }

  stop() {
    this.epoch++;
    this.pumping = false;
    this.abort.abort();
    this.abort = new AbortController();
    this.queue = [];
    this.synthChain = Promise.resolve();
    this.nextPlayAt = 0;
    const prev = this.scheduled;
    this.scheduled = [];
    this.current = null;
    for (const p of prev) {
      p.src.onended = null;
      try { p.src.stop(); } catch { /* not started */ }
      p.resolve();
    }
    this.speaking = false;
    this.owner = null;
    this.captionChunks = [];
    this.activeChunkIndex = -1;
    this.lastLang = 'en';
    this.notify();
  }

  /** Resolves when nothing is queued or playing. */
  whenIdle(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    return new Promise((resolve) => {
      const un = this.subscribe(() => {
        if (!this.busy) { un(); resolve(); }
      });
    });
  }
}

export const speaker = new Speaker();
