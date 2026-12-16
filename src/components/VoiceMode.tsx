import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CustomPersona, DuplexStatus, Message, OpenAiTool, Prefs, ThinkingLevel, ToolCallRecord } from '../types';
import { api } from '../lib/api';
import { concatClips, Mic, type Clip } from '../lib/audio';
import { uid } from '../lib/db';
import { DuplexClient } from '../lib/duplex';
import { personaPrompt, resolvePersona, type PersonaRef } from '../lib/personas';
import { FISH_PROSODY_PROMPT, TOOLKIT_PROMPT, WEB_SEARCH_PROMPT } from '../lib/prefs';
import { speaker, type CaptionState } from '../lib/speech';
import { stripSpeechMarkup } from '../lib/markdown';
import type { Chat } from '../lib/useChat';
import { IconArrowDown, IconBrain, IconCaptions, IconGlobe, IconHeadphones, IconMic, IconRefresh, IconSend, IconStop, IconTerminal, IconVolume, IconX } from './Icons';
import { DevicePicker } from './DevicePicker';
import { isSharedBluetoothAudio, setActiveMic } from '../lib/devices';

/** Clean a message into readable Spotify-lyrics-style lines (strips <no_tts> & inline [pause]/[chuckle] cues). */
function toCaptionLines(raw: string): string[] {
  const clean = stripSpeechMarkup(raw)
    .replace(/\[[a-z0-9 ,'-]{2,48}\]/gi, '')
    .replace(/\s+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  if (!clean) return [];
  const lines: string[] = [];
  for (const para of clean.split(/\n+/)) {
    const p = para.trim();
    if (!p) continue;
    // split sentences for lyric-like pacing
    const parts = p.split(/(?<=[.!?…।]["'”’)\]]*)\s+/);
    for (const s of parts) {
      const t = s.trim();
      if (t) lines.push(t);
    }
  }
  return lines;
}

function userLine(m: Message): string {
  const parts: string[] = [];
  for (const a of m.attachments ?? []) {
    if (a.kind === 'audio' && a.transcript && a.transcript !== '…' && a.transcript !== '(no speech detected)') {
      parts.push(a.transcript.trim());
    }
  }
  if (m.content.trim()) parts.push(m.content.trim());
  return parts.join(' ').trim();
}

type VState = 'starting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'paused' | 'error';

const LABEL: Record<VState, string> = {
  starting: 'Starting microphone…',
  listening: 'Listening',
  hearing: 'Hearing you…',
  thinking: 'Thinking…',
  speaking: 'Speaking — tap to interrupt',
  paused: 'Paused — tap to resume',
  error: 'Microphone error',
};

type TurnMode = Prefs['voiceTurnMode'];

export const TURN_MODES: { id: TurnMode; name: string; hint: string }[] = [
  { id: 'quick', name: 'Quick', hint: 'Replies after a short pause' },
  { id: 'patient', name: 'Patient', hint: 'Waits through thinking pauses' },
  { id: 'tap', name: 'Tap to send', hint: 'Never cuts you off: tap or press Space when done' },
];

const HEARING_LABEL: Record<TurnMode, string> = {
  quick: 'Hearing you…',
  patient: 'Hearing you… take your time',
  tap: 'Hearing you: tap when you’re done',
};

const END_PHRASES = new Set([
  'end conversation', 'end the conversation', 'end this conversation',
  'end chat', 'end the chat', 'end call', 'end the call',
  'end voice', 'end voice mode', 'exit voice', 'exit voice mode',
  'close voice', 'close voice mode', 'turn off voice', 'turn off voice mode',
  'stop conversation', 'stop the conversation', 'stop listening', 'stop voice', 'stop voice mode',
  'hang up', 'disconnect', 'go to sleep', 'sleep',
  'goodbye', 'good bye', 'bye', 'bye bye', 'see you later', 'talk to you later', 'good night', 'goodnight',
  'thats all', 'that is all', 'im done', 'i am done', 'were done', 'we are done',
]);

const REPLAY_PHRASES = new Set([
  'repeat that', 'say that again', 'replay that', 'play that again',
  'replay last message', 'replay the last message', 'repeat the last message',
  'can you repeat that', 'could you repeat that', 'can you say that again', 'could you say that again',
  'repeat what you said', 'say what you said again', 'replay',
]);

function normalizeVoiceCmd(transcript: string): string {
  let s = transcript
    .trim()
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s.split(' ').length > 8) return '';
  for (let i = 0; i < 3; i++) {
    s = s
      .replace(/^(?:hey\s+parley|ok\s+parley|okay\s+parley|parley|hey|okay|ok|alright|all right|thank you|thanks|please|well|um|uh)\s+/, '')
      .replace(/\s+(?:please|thanks|thank you|for now|right now|now|parley)$/, '')
      .trim();
  }
  return s;
}

/** Matches short, deliberate voice commands/sign-offs to end voice mode hands-free without misfiring mid-conversation. */
function isEndVoiceCommand(transcript: string): boolean {
  if (/^[バイバイ]+[!！。\s]*$/.test(transcript.trim())) return true; // Cohere ASR sometimes outputs "Bye bye" in Katakana
  const s = normalizeVoiceCmd(transcript);
  return !!s && END_PHRASES.has(s);
}

/** Matches short hands-free replay commands ("repeat that", "say that again", "replay that"). */
function isReplayVoiceCommand(transcript: string): boolean {
  const s = normalizeVoiceCmd(transcript);
  return !!s && REPLAY_PHRASES.has(s);
}

interface Props {
  prefs: Prefs;
  update: (p: Partial<Prefs>) => void;
  chat: Chat;
  ttsReady: boolean;
  ttsLabel: string;
  duplex: DuplexStatus | null;
  duplexReady: boolean;
  mcpTools: OpenAiTool[];
  memoryTools: OpenAiTool[];
  toolkitTools: OpenAiTool[];
  customPersonas: CustomPersona[];
  personaRef: PersonaRef;
  webAvailable: boolean;
  /** how your speech reaches the model, e.g. 'hears audio' or 'ASR: qwen3-asr' */
  hearing: string;
  /** longest clip the current model path accepts (Gemma audio: 30 s) */
  maxClipSec: number;
  context?: React.ReactNode;
  persona?: React.ReactNode;
  onStartTts: () => void;
  onStartDuplex: () => void;
  onSpeak: (m: Message) => void;
  onClose: () => void;
  onVoiceExit?: (phrase: string) => void;
  onError: (m: string) => void;
}

function cssVar(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function micOptions(p: Prefs, maxClipSec: number) {
  return {
    silenceMs: p.voiceTurnMode === 'patient' ? p.vadPatientMs : p.vadSilenceMs,
    endOnSilence: p.voiceTurnMode !== 'tap',
    sensitivity: p.vadSensitivity,
    maxSec: maxClipSec,
  };
}

function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const MEMORY_TOOL_NAMES = new Set(['memory_save', 'memory_forget', 'memory_recall']);
const TOOLKIT_TOOL_NAMES = new Set(['get_current_time', 'get_system_stats', 'render_chart', 'get_weather', 'run_python', 'list_workspace_files']);
const DUPE_GUARD_TOOLS = new Set(['searxng_web_search', 'firecrawl_scrape', 'get_weather']);

function normalizeToolKey(name: string, args: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(args).sort()) sorted[k] = args[k];
  return `${name}:${JSON.stringify(sorted)}`;
}

function formatToolLabel(name: string, args: Record<string, unknown>): string {
  if (name === 'memory_save' && typeof args.content === 'string' && args.content.trim()) return args.content.trim().slice(0, 64);
  if (name === 'get_weather') {
    const locs = Array.isArray(args.locations) ? args.locations.filter((x): x is string => typeof x === 'string') : [];
    return locs.length ? locs.join(', ').slice(0, 64) : 'weather forecast';
  }
  if (name === 'get_system_stats') return 'GPU & system telemetry';
  if (name === 'render_chart') return typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 64) : 'chart dashboard';
  if (name === 'run_python') return typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 64) : 'Python script';
  if (name === 'get_current_time') return 'local time';
  if (name === 'list_workspace_files') return 'workspace files';
  if (typeof args.query === 'string' && args.query.trim()) return args.query.trim().slice(0, 64);
  if (typeof args.url === 'string' && args.url.trim()) {
    try {
      const u = new URL(args.url.trim());
      const p = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
      return (u.hostname.replace(/^www\./, '') + p).slice(0, 64);
    } catch {
      return args.url.trim().slice(0, 64);
    }
  }
  return name.replace(/_/g, ' ');
}

function formatToolCaption(tc: ToolCallRecord): string {
  const r = tc.status === 'running';
  if (tc.name === 'firecrawl_scrape') return `${r ? 'Reading' : 'Read'} ${tc.label}`;
  if (tc.name === 'memory_save') return `${r ? 'Remembering' : 'Remembered'} “${tc.label}”`;
  if (tc.name === 'memory_recall') return `${r ? 'Recalling' : 'Recalled'} “${tc.label}”`;
  if (tc.name === 'memory_forget') return `${r ? 'Forgetting' : 'Forgot'} “${tc.label}”`;
  if (tc.name === 'get_weather') return `${r ? 'Checking weather' : 'Checked weather'} · ${tc.label}`;
  if (tc.name === 'get_system_stats') return `${r ? 'Checking' : 'Checked'} GPU & system stats`;
  if (tc.name === 'render_chart') return `${r ? 'Rendering' : 'Rendered'} ${tc.label}`;
  if (tc.name === 'run_python') return `${r ? 'Running' : 'Ran'} ${tc.label}`;
  if (tc.name === 'get_current_time') return `${r ? 'Checking' : 'Checked'} local time`;
  if (tc.name === 'list_workspace_files') return `${r ? 'Listing' : 'Listed'} workspace files`;
  return `${r ? 'Searching' : 'Searched'} “${tc.label}”`;
}

function formatCallTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function userAudioDuration(m: Message): number | null {
  const a = (m.attachments ?? []).find((x) => x.kind === 'audio' && typeof x.duration === 'number');
  return a?.duration ?? null;
}

const EMPTY_CAP: CaptionState = { owner: null, chunks: [], activeIndex: -1, speaking: false };

export function VoiceMode({ prefs, update, chat, ttsReady, ttsLabel, duplex, duplexReady, mcpTools, memoryTools, toolkitTools, customPersonas, personaRef, webAvailable, hearing, maxClipSec, context, persona, onStartTts, onStartDuplex, onSpeak, onClose, onVoiceExit, onError }: Props) {
  const isDuplex = prefs.voiceEngine === 'duplex';
  const [state, setState] = useState<VState>('starting');
  const stateRef = useRef<VState>('starting');
  const mic = useRef<Mic | null>(null);
  const duplexRef = useRef<DuplexClient | null>(null);
  const duplexConvId = useRef<string | null>(null);
  const duplexAsstMsg = useRef<Message | null>(null);
  const duplexMuted = useRef(false);
  const [duplexCap, setDuplexCap] = useState<CaptionState>(EMPTY_CAP);
  const [fillerWhisper, setFillerWhisper] = useState('');
  const [callSec, setCallSec] = useState(0);
  const [lastLatencyMs, setLastLatencyMs] = useState<number | null>(null);
  const micLevel = useRef(0);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [errMsg, setErrMsg] = useState('');
  const [showDevices, setShowDevices] = useState(false);
  const [micLabel, setMicLabel] = useState('');
  const [ccDetached, setCcDetached] = useState(false);
  const ccScroll = useRef<HTMLDivElement>(null);
  const activeLine = useRef<HTMLParagraphElement>(null);
  const ccAutoScrolling = useRef(false);
  const sharedBtRef = useRef(false);
  const turnRef = useRef(0);
  const cap = useSyncExternalStore(
    (cb) => speaker.subscribe(cb),
    () => speaker.captionState,
  );
  const showCc = prefs.voiceCaptions !== false;
  /** the clip of the turn in flight, until its reply starts playing */
  const lastClip = useRef<Clip | null>(null);
  /** set when you resume talking before the reply played: merged into your next clip */
  const carryOver = useRef<Clip | null>(null);
  const live = useRef({ chat, prefs, ttsReady, duplexReady, mcpTools, memoryTools, toolkitTools, customPersonas, personaRef, maxClipSec, onSpeak, onClose, onVoiceExit });
  live.current = { chat, prefs, ttsReady, duplexReady, mcpTools, memoryTools, toolkitTools, customPersonas, personaRef, maxClipSec, onSpeak, onClose, onVoiceExit };
  const duplexMemorySnap = useRef('');
  const duplexCallTurns = useRef(0);
  const seenTurnTools = useRef<Set<string>>(new Set());

  const buildDuplexInstructions = useCallback((p: Prefs, webOn: boolean, scriptsOn: boolean, memSnapshot: string) => {
    const activePersona = live.current.chat.active?.persona ?? live.current.personaRef;
    const now = new Date();
    const dateStr = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const parts = [
      `Today is ${dateStr}.`,
      personaPrompt(activePersona, p.systemPrompt, webOn, live.current.customPersonas),
      memSnapshot,
      p.voiceSystemPrompt,
      FISH_PROSODY_PROMPT,
    ];
    if (webOn) parts.push(WEB_SEARCH_PROMPT);
    if (scriptsOn) parts.push(TOOLKIT_PROMPT);
    return parts.filter((s) => s.trim()).join('\n\n');
  }, []);

  const set = useCallback((s: VState) => {
    stateRef.current = s;
    setState(s);
  }, []);

  const resumeListening = useCallback(() => {
    void mic.current?.resumeCapture().catch(() => {});
    set('listening');
  }, [set]);

  const interrupt = useCallback(() => {
    turnRef.current++;
    live.current.chat.stop();
    speaker.stop();
  }, []);

  const replayMessage = useCallback(
    async (target: Message) => {
      if (!target?.content?.trim() || !live.current.ttsReady) return;
      const turn = ++turnRef.current;
      live.current.chat.stop();
      speaker.stop();
      lastClip.current = null;
      setCcDetached(false);
      if (!live.current.prefs.bargeIn && sharedBtRef.current) {
        mic.current?.suspendCapture();
        speaker.setOutputGate(api.btA2dp());
      } else {
        if (!live.current.prefs.bargeIn) mic.current?.pause(true);
        speaker.setOutputGate(null);
      }
      set('thinking');
      live.current.onSpeak(target);
      await speaker.whenIdle();
      if (turn !== turnRef.current) return;
      if (stateRef.current !== 'paused') resumeListening();
    },
    [set, resumeListening],
  );

  const runTurn = useCallback(
    async (clip: Clip) => {
      const turn = ++turnRef.current;
      const { chat, ttsReady } = live.current;
      lastClip.current = clip;
      // On a shared Bluetooth speaker/headset (e.g. SRS-XB13) with barge-in off, release the capture
      // stream AND immediately force PipeWire back from 8 kHz CVSD HFP to 48 kHz AAC A2DP (skipping
      // WirePlumber's 2-second restore delay) while holding playback until A2DP settles.
      if (!live.current.prefs.bargeIn && sharedBtRef.current) {
        mic.current?.suspendCapture();
        speaker.setOutputGate(api.btA2dp());
      } else {
        speaker.setOutputGate(null);
      }
      set('thinking');
      let endedByVoice = false;
      let replayedByVoice = false;
      const r = await chat.send({
        text: '',
        attachments: [{ id: uid(), kind: 'audio', name: 'Voice', mime: 'audio/wav', data: clip.wavBase64, duration: clip.duration }],
        speak: ttsReady,
        voice: true,
        persona: live.current.personaRef,
        onVoiceTranscript: (transcript) => {
          // Ignore empty/noise clips so background sounds don't trigger phantom replies
          if (!transcript || transcript === '(no speech detected)') {
            return true;
          }
          if (isReplayVoiceCommand(transcript)) {
            const prevAsst = [...(live.current.chat.active?.messages ?? [])]
              .reverse()
              .find((m) => m.role === 'assistant' && !m.pending && m.content.trim());
            if (prevAsst) {
              replayedByVoice = true;
              setTimeout(() => void replayMessage(prevAsst), 0);
              return true;
            }
          }
          if (!isEndVoiceCommand(transcript)) return false;
          endedByVoice = true;
          turnRef.current++;
          lastClip.current = null;
          mic.current?.pause(true);
          speaker.endTone();
          setTimeout(() => {
            if (live.current.onVoiceExit) live.current.onVoiceExit(transcript);
            else live.current.onClose();
          }, 280);
          return true;
        },
      });
      if (endedByVoice || replayedByVoice || turn !== turnRef.current) return;
      if (r && ttsReady) await speaker.whenIdle();
      if (turn !== turnRef.current) return;
      lastClip.current = null;
      if (stateRef.current !== 'paused') resumeListening();
    },
    [set, resumeListening, replayMessage],
  );

  // Standard voice mode microphone lifecycle (skipped when Full-Duplex engine is active)
  useEffect(() => {
    if (isDuplex) return;
    setErrMsg('');
    set('starting');
    const m = new Mic({
      mode: 'vad',
      ...micOptions(live.current.prefs, live.current.maxClipSec),
      // Bluetooth headset mic open → its stereo channel goes silent; route replies to its hands-free channel
      onDevice: (label) => {
        setActiveMic(label);
        setMicLabel(label);
        void isSharedBluetoothAudio(label).then((bt) => { sharedBtRef.current = bt; });
      },
      onLevel: (rms) => { micLevel.current = Math.min(1, rms * 10); },
      onSpeechStart: () => {
        const s = stateRef.current;
        if (s === 'thinking' && lastClip.current) {
          // You kept talking before the reply started: drop that turn and merge both clips.
          carryOver.current = lastClip.current;
          lastClip.current = null;
          interrupt();
          live.current.chat.retractLastTurn();
        } else if (s === 'speaking' || s === 'thinking') {
          interrupt(); // barge-in
        }
        set('hearing');
      },
      onUtterance: (clip) => {
        const prev = carryOver.current;
        carryOver.current = null;
        void runTurn(prev ? concatClips([prev.wavBase64, clip.wavBase64], 0.3, live.current.maxClipSec) : clip);
      },
    });
    mic.current = m;
    m.open().then(
      () => set('listening'),
      (e) => {
        setErrMsg((e as Error).message);
        set('error');
        onError(`Microphone unavailable: ${(e as Error).message}`);
      },
    );
    return () => {
      m.close();
      mic.current = null;
      setActiveMic(''); // back to the high-quality output
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDuplex]);

  // Live call duration timer for Full-Duplex mode
  useEffect(() => {
    if (!isDuplex || !duplexReady) {
      setCallSec(0);
      return;
    }
    const t0 = Date.now();
    setCallSec(0);
    const id = setInterval(() => setCallSec(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(id);
  }, [isDuplex, duplexReady]);

  // Full-Duplex mode lifecycle (Fish Realtime1-Mini via /proxy/realtime)
  useEffect(() => {
    if (!isDuplex) return;
    live.current.chat.stop();
    speaker.stop();
    setErrMsg('');
    setFillerWhisper('');
    setLastLatencyMs(null);
    setDuplexCap(EMPTY_CAP);
    duplexMuted.current = false;
    duplexAsstMsg.current = null;
    if (!duplexReady) {
      set('paused');
      return;
    }

    let cancelled = false;
    set('starting');
    duplexCallTurns.current = 0;
    seenTurnTools.current.clear();
    const p = live.current.prefs;
    const activePersonaRef = live.current.chat.active?.persona ?? live.current.personaRef;
    const pMeta = resolvePersona(activePersonaRef.id, live.current.customPersonas);
    const webTools = p.webSearch && live.current.mcpTools.length ? live.current.mcpTools : [];
    const kitTools = p.scriptsEnabled !== false && live.current.toolkitTools.length ? live.current.toolkitTools : [];
    const memTools = pMeta.memoryEnabled && live.current.memoryTools.length ? live.current.memoryTools : [];
    const tools = [...webTools, ...kitTools, ...memTools];
    const existingMsgs = live.current.chat.active?.messages ?? [];
    const seedHistory = existingMsgs
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.pending)
      .map((m) => ({
        role: m.role as 'user' | 'assistant',
        text: m.role === 'user' ? userLine(m) : m.content.trim(),
      }))
      .filter((m) => m.text && m.text !== 'Spoken turn');

    const ensureConv = async () => {
      if (!duplexConvId.current) {
        duplexConvId.current = await live.current.chat.ensureConversation(live.current.personaRef);
      }
      return duplexConvId.current;
    };

    let activeClient: DuplexClient | null = null;
    void (async () => {
      let memSnap = '';
      if (pMeta.memoryEnabled) {
        try {
          const bundle = await api.memoryBundle(pMeta.id, pMeta.name);
          memSnap = bundle.snapshot || '';
        } catch { /* best effort */ }
      }
      if (cancelled) return;
      duplexMemorySnap.current = memSnap;

      const client = new DuplexClient({
        instructions: buildDuplexInstructions(p, webTools.length > 0, kitTools.length > 0, memSnap),
        voice: pMeta.voice || undefined,
        tools,
        seedHistory,
        onDevice: (label) => {
          setActiveMic(label);
          setMicLabel(label);
        },
        onState: (ds) => {
          if (cancelled) return;
          set(ds === 'connecting' ? 'starting' : ds);
          if (ds === 'hearing' || ds === 'listening') setFillerWhisper('');
        },
        onCaptionUpdate: (nextCap) => {
          if (!cancelled) setDuplexCap(nextCap);
        },
        onLatency: (ms) => {
          if (!cancelled) setLastLatencyMs(ms);
        },
        onUserSpeechStart: () => {
          if (cancelled) return;
          setFillerWhisper('');
        },
        onUserTurnCommitted: (_itemId, clip) => {
          if (cancelled) return;
          duplexCallTurns.current++;
          seenTurnTools.current.clear();
          duplexAsstMsg.current = null;
          setFillerWhisper('');
          void ensureConv().then((convId) => {
            if (cancelled) return;
            live.current.chat.upsertMessage(convId, {
              id: uid(),
              role: 'user',
              content: '',
              attachments: clip
                ? [{ id: uid(), kind: 'audio', name: 'Voice', mime: 'audio/wav', data: clip.wavBase64, duration: clip.duration }]
                : undefined,
              createdAt: Date.now(),
              voice: true,
            });
          });
        },
        onAssistantStart: () => {
          if (cancelled) return;
          if (!duplexAsstMsg.current || !duplexAsstMsg.current.pending) {
            const msg: Message = {
              id: uid(),
              role: 'assistant',
              content: '',
              createdAt: Date.now(),
              pending: true,
              model: 'fish-realtime1-mini',
              voice: true,
            };
            duplexAsstMsg.current = msg;
            duplexRef.current?.setCaptionOwner(msg.id, true);
            void ensureConv().then((convId) => {
              if (cancelled || !duplexAsstMsg.current) return;
              live.current.chat.upsertMessage(convId, duplexAsstMsg.current, false);
            });
          }
        },
        onTranscriptDelta: (_rid, delta, isFiller) => {
          if (cancelled) return;
          if (isFiller) {
            setFillerWhisper(delta);
            return;
          }
          setFillerWhisper('');
          const cur = duplexAsstMsg.current;
          if (!cur) return;
          const sep = cur.content && !/\s$/.test(cur.content) && !/^\s/.test(delta) ? ' ' : '';
          const next: Message = { ...cur, content: cur.content + sep + delta, pending: true };
          duplexAsstMsg.current = next;
          if (duplexConvId.current) {
            live.current.chat.upsertMessage(duplexConvId.current, next, false);
          }
        },
        onToolCall: async ({ callId, name, argumentsJson }) => {
          const parsed = parseToolArgs(argumentsJson);
          const rec: ToolCallRecord = {
            id: callId,
            name,
            label: formatToolLabel(name, parsed),
            args: parsed,
            status: 'running',
          };
          const convId = await ensureConv();
          const base = duplexAsstMsg.current ?? {
            id: uid(),
            role: 'assistant' as const,
            content: '',
            createdAt: Date.now(),
            pending: true,
            model: 'fish-realtime1-mini',
            voice: true,
          };
          if (!duplexAsstMsg.current) duplexRef.current?.setCaptionOwner(base.id, true);
          const list = [...(base.toolCalls ?? []), rec];
          duplexAsstMsg.current = { ...base, toolCalls: list };
          if (!cancelled) live.current.chat.upsertMessage(convId, duplexAsstMsg.current, false);
          try {
            const dupeKey = DUPE_GUARD_TOOLS.has(name) ? normalizeToolKey(name, parsed) : '';
            if (dupeKey && seenTurnTools.current.has(dupeKey)) {
              rec.status = 'done';
              rec.durationMs = 0;
              if (!cancelled && duplexAsstMsg.current) {
                duplexAsstMsg.current = { ...duplexAsstMsg.current, toolCalls: [...(duplexAsstMsg.current.toolCalls ?? [])] };
                live.current.chat.upsertMessage(convId, duplexAsstMsg.current, false);
              }
              return 'Already fetched this exact query above — synthesize your answer now without repeating searches.';
            }
            if (dupeKey) seenTurnTools.current.add(dupeKey);
            const curPersonaRef = live.current.chat.active?.persona ?? live.current.personaRef;
            const res = MEMORY_TOOL_NAMES.has(name)
              ? await api.memoryToolCall(curPersonaRef.id, name, parsed)
              : TOOLKIT_TOOL_NAMES.has(name)
                ? await api.toolkitCall(name, parsed)
                : await api.mcpCall(name, parsed);
            rec.status = res.ok ? 'done' : 'error';
            rec.durationMs = res.durationMs;
            rec.sources = res.sources;
            if (!res.ok) rec.error = res.error ?? 'Tool call failed';
            if (!cancelled && duplexAsstMsg.current) {
              duplexAsstMsg.current = { ...duplexAsstMsg.current, toolCalls: [...(duplexAsstMsg.current.toolCalls ?? [])] };
              live.current.chat.upsertMessage(convId, duplexAsstMsg.current, false);
            }
            const MAX_TOOL_CHARS = 8000;
            return res.content.length > MAX_TOOL_CHARS
              ? `${res.content.slice(0, MAX_TOOL_CHARS)}\n...[truncated]`
              : res.content;
          } catch (err) {
            const msg = (err as Error).message || 'Tool call failed';
            rec.status = 'error';
            rec.error = msg;
            if (!cancelled && duplexAsstMsg.current) {
              duplexAsstMsg.current = { ...duplexAsstMsg.current, toolCalls: [...(duplexAsstMsg.current.toolCalls ?? [])] };
              live.current.chat.upsertMessage(convId, duplexAsstMsg.current, false);
            }
            return `Tool error: ${msg}`;
          }
        },
        onAssistantDone: (_rid, status, reason, transcript, hasFunctionCalls) => {
          if (cancelled) return;
          setFillerWhisper('');
          const cur = duplexAsstMsg.current;
          if (!cur) return;
          const hasRunningTools = (cur.toolCalls ?? []).some((tc) => tc.status === 'running');
          if ((hasRunningTools || hasFunctionCalls) && status === 'completed') {
            // Response #1 ended after dispatching tool calls (fast tools like memory_save or
            // get_current_time may already have resolved in 0-2 ms). Keep duplexAsstMsg open so
            // Response #2's spoken reply streams into the same bubble instead of saving an empty one.
            if (duplexConvId.current && cur.toolCalls?.length) {
              live.current.chat.upsertMessage(duplexConvId.current, cur, false);
            }
            return;
          }
          const text = (cur.content || transcript).trim();
          const interrupted = status === 'cancelled' && (reason === 'turn_detected' || reason === 'client_cancelled');
          const finalMsg: Message = {
            ...cur,
            content: text,
            pending: false,
            ...(interrupted && text ? { interrupted: true } : {}),
          };
          duplexAsstMsg.current = null;
          if (duplexConvId.current && (finalMsg.content.trim() || finalMsg.toolCalls?.length)) {
            live.current.chat.upsertMessage(duplexConvId.current, finalMsg, true);
          }
        },
        onError: (msg) => {
          if (cancelled) return;
          setErrMsg(msg);
          onError(msg);
        },
      });
      activeClient = client;
      duplexRef.current = client;
      try {
        await client.start();
      } catch (e) {
        if (cancelled) return;
        setErrMsg((e as Error).message);
        set('error');
        onError(`Full-Duplex start failed: ${(e as Error).message}`);
      }
    })();

    return () => {
      cancelled = true;
      activeClient?.close();
      duplexRef.current = null;
      duplexAsstMsg.current = null;
      setDuplexCap(EMPTY_CAP);
      setFillerWhisper('');
      setActiveMic('');
      // Quiet post-call consolidation ("sleep" pass) when >= 2 turns occurred
      const finalPersonaRef = live.current.chat.active?.persona ?? live.current.personaRef;
      const finalMeta = resolvePersona(finalPersonaRef.id, live.current.customPersonas);
      const msgsToConsolidate = live.current.chat.active?.messages ?? [];
      if (duplexCallTurns.current >= 2 && finalMeta.memoryEnabled && msgsToConsolidate.length >= 2) {
        void api.consolidateMemory({
          personaId: finalMeta.id,
          personaName: finalMeta.name,
          messages: msgsToConsolidate.slice(-24).map((m) => ({
            role: m.role,
            content: m.content,
            attachments: m.attachments?.map((a) => ({ ...a, data: '' })),
          })),
          endpointId: live.current.prefs.endpointId,
          model: live.current.prefs.model,
        }).catch(() => {});
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDuplex, duplexReady]);

  // Live-update instructions, persona voice & tools during an active Full-Duplex session
  useEffect(() => {
    if (!isDuplex || !duplexRef.current) return;
    const activePersonaRef = chat.active?.persona ?? personaRef;
    const pMeta = resolvePersona(activePersonaRef.id, customPersonas);
    const webTools = prefs.webSearch && mcpTools.length ? mcpTools : [];
    const kitTools = prefs.scriptsEnabled !== false && toolkitTools.length ? toolkitTools : [];
    const memTools = pMeta.memoryEnabled && memoryTools.length ? memoryTools : [];
    let stale = false;
    void (async () => {
      let snap = duplexMemorySnap.current;
      if (pMeta.memoryEnabled) {
        try {
          snap = (await api.memoryBundle(pMeta.id, pMeta.name)).snapshot || '';
          duplexMemorySnap.current = snap;
        } catch { /* keep cached */ }
      } else {
        snap = '';
      }
      if (stale || !duplexRef.current) return;
      duplexRef.current.updateSession({
        instructions: buildDuplexInstructions(prefs, webTools.length > 0, kitTools.length > 0, snap),
        voice: pMeta.voice || '',
        tools: [...webTools, ...kitTools, ...memTools],
      });
    })();
    return () => { stale = true; };
  }, [isDuplex, prefs.webSearch, prefs.scriptsEnabled, prefs.systemPrompt, prefs.voiceSystemPrompt, personaRef, chat.active?.persona, mcpTools, memoryTools, toolkitTools, customPersonas, buildDuplexInstructions]);

  useEffect(() => {
    mic.current?.setOptions(micOptions(prefs, maxClipSec));
  }, [prefs, maxClipSec]);

  // reflect speaker state; once the reply is audible, continuation no longer applies
  useEffect(
    () =>
      speaker.subscribe(() => {
        if (speaker.speaking && stateRef.current === 'thinking') {
          lastClip.current = null;
          if (!live.current.prefs.bargeIn) mic.current?.pause(true);
          set('speaking');
        } else if (!speaker.speaking && stateRef.current === 'speaking' && live.current.chat.streamingId) {
          // Bridge phrase finished while a web search or final answer is still in flight
          set('thinking');
        }
      }),
    [set],
  );

  // leaving voice mode stops everything
  useEffect(() => () => { turnRef.current++; speaker.stop(); }, []);

  // take keyboard focus from the Talk button behind us, so Space reaches the orb shortcut
  const overlay = useRef<HTMLDivElement>(null);
  useEffect(() => { overlay.current?.focus(); }, []);

  const onOrb = () => {
    const s = stateRef.current;
    if (live.current.prefs.voiceEngine === 'duplex') {
      if (!duplexRef.current) return;
      if (s === 'speaking' || s === 'thinking') {
        duplexRef.current.interrupt();
      } else if (duplexMuted.current) {
        duplexMuted.current = false;
        duplexRef.current.setMuted(false);
      } else {
        duplexMuted.current = true;
        duplexRef.current.setMuted(true);
      }
      return;
    }
    if (s === 'speaking' || s === 'thinking') {
      interrupt();
      lastClip.current = null;
      resumeListening();
    } else if (s === 'paused') {
      resumeListening();
    } else if (s === 'hearing' && live.current.prefs.voiceTurnMode === 'tap') {
      mic.current?.commit(); // send what you said
    } else if (s === 'listening' || s === 'hearing') {
      mic.current?.pause(true);
      set('paused');
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      const t = e.target instanceof Element ? e.target : null;
      // Space is the orb shortcut everywhere except text fields (preventDefault stops a focused button from also firing)
      if (e.key === ' ' && !t?.closest('input,textarea,select')) { e.preventDefault(); onOrb(); }
      if (e.key.toLowerCase() === 'c' && !e.ctrlKey && !e.metaKey && !e.altKey && !t?.closest('input,textarea,select')) {
        update({ voiceCaptions: !(prefs.voiceCaptions !== false) });
      }
      if (e.key.toLowerCase() === 'r' && !e.ctrlKey && !e.metaKey && !e.altKey && !t?.closest('input,textarea,select')) {
        const last = [...(live.current.chat.active?.messages ?? [])]
          .reverse()
          .find((m) => m.role === 'assistant' && !m.pending && m.content.trim());
        if (last) void replayMessage(last);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // orb animation
  useEffect(() => {
    const c = canvas.current!;
    const ctx = c.getContext('2d')!;
    let raf = 0;
    let t = 0;
    let smooth = 0;
    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const size = c.clientWidth;
      if (c.width !== size * dpr) { c.width = size * dpr; c.height = size * dpr; }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);
      const s = stateRef.current;
      const dx = duplexRef.current;
      const raw = dx
        ? (s === 'speaking' ? dx.outputLevel() : s === 'listening' || s === 'hearing' ? dx.inputLevel() : 0)
        : (s === 'speaking' ? speaker.level() : s === 'listening' || s === 'hearing' ? micLevel.current : 0);
      smooth += (raw - smooth) * 0.25;
      t += s === 'thinking' ? 0.05 : 0.018;
      const cx = size / 2, cy = size / 2;
      const base = size * 0.3 * (s === 'paused' ? 0.85 : 1);
      const amp = size * (0.012 + smooth * 0.09);
      const colA = s === 'speaking' ? cssVar('--orb-speak-a') : s === 'thinking' ? cssVar('--orb-think-a') : cssVar('--orb-listen-a');
      const colB = s === 'speaking' ? cssVar('--orb-speak-b') : s === 'thinking' ? cssVar('--orb-think-b') : cssVar('--orb-listen-b');

      // glow
      const glow = ctx.createRadialGradient(cx, cy, base * 0.6, cx, cy, size / 2);
      glow.addColorStop(0, colA + '55');
      glow.addColorStop(1, colA + '00');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, size, size);

      for (let layer = 0; layer < 3; layer++) {
        ctx.beginPath();
        const N = 96;
        for (let i = 0; i <= N; i++) {
          const a = (i / N) * Math.PI * 2;
          const wob =
            Math.sin(a * 3 + t * (1.3 + layer * 0.4)) * 0.5 +
            Math.sin(a * 5 - t * (1.7 - layer * 0.3) + layer) * 0.35 +
            Math.sin(a * 2 + t * 0.7 + layer * 2) * 0.4;
          const r = base * (1 - layer * 0.07) + wob * amp * (1 + layer * 0.3);
          const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        const g = ctx.createLinearGradient(cx - base, cy - base, cx + base, cy + base);
        const rot = s === 'thinking' ? (Math.sin(t) + 1) / 2 : 0;
        g.addColorStop(0, layer === 0 ? colA : colB);
        g.addColorStop(Math.min(0.95, 0.5 + rot * 0.4), layer === 0 ? colB : colA);
        ctx.globalAlpha = layer === 0 ? 1 : 0.35;
        ctx.fillStyle = g;
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  const msgs = chat.active?.messages ?? [];
  const lastAsst = [...msgs].reverse().find((m: Message) => m.role === 'assistant');
  const activeTool = lastAsst?.pending ? lastAsst.toolCalls?.find((tc) => tc.status === 'running') : undefined;
  const turns = msgs.filter((m) => m.role === 'user').length;
  const mode = prefs.voiceTurnMode;
  const toolLabel = activeTool ? `${formatToolCaption(activeTool)}…` : null;
  const label =
    isDuplex && !duplexReady
      ? (duplex?.state === 'starting' ? 'Starting Full-Duplex…' : 'Full-Duplex offline')
    : state === 'error' ? `${LABEL.error}: ${errMsg}`
    : toolLabel && (state === 'thinking' || state === 'speaking') ? toolLabel
    : isDuplex && state === 'starting' ? 'Connecting Full-Duplex…'
    : isDuplex && state === 'hearing' ? 'Hearing you…'
    : isDuplex && state === 'listening' ? 'Live · talk or interrupt anytime'
    : state === 'hearing' ? (carryOver.current ? 'Continuing your thought…' : HEARING_LABEL[mode])
    : state === 'listening' && mode === 'tap' ? 'Listening: talk, then tap to send'
    : LABEL[state];

  const activeCap = isDuplex ? duplexCap : cap;

  // Auto-scroll live CC smoothly to the active spoken line (or bottom while streaming), unless user scrolled up
  const lastAsstContent = lastAsst?.content ?? '';
  useEffect(() => {
    if (!showCc || ccDetached) return;
    const el = ccScroll.current;
    if (!el) return;
    ccAutoScrolling.current = true;
    if (activeLine.current) {
      activeLine.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
    const t = setTimeout(() => { ccAutoScrolling.current = false; }, 450);
    return () => clearTimeout(t);
  }, [showCc, ccDetached, activeCap.owner, activeCap.activeIndex, activeCap.chunks.length, msgs.length, lastAsstContent]);

  const onCcScroll = () => {
    if (ccAutoScrolling.current) return;
    const el = ccScroll.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    setCcDetached(!nearBottom);
  };

  const snapCcLive = () => {
    setCcDetached(false);
    const el = ccScroll.current;
    if (!el) return;
    ccAutoScrolling.current = true;
    if (activeLine.current) activeLine.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    else el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setTimeout(() => { ccAutoScrolling.current = false; }, 450);
  };

  return (
    <div className={`voice-overlay ${showCc ? 'with-cc' : ''}`} role="dialog" aria-label="Voice conversation" tabIndex={-1} ref={overlay}>
      <div className="voice-top">
        <div className="voice-meta">
          <div className="seg compact" role="radiogroup" aria-label="Voice engine">
            <button
              role="radio"
              aria-checked={!isDuplex}
              className={!isDuplex ? 'on' : ''}
              onClick={() => update({ voiceEngine: 'standard' })}
              title="Turn-based voice mode (Qwen4 + audio.cpp)"
            >
              Standard
            </button>
            <button
              role="radio"
              aria-checked={isDuplex}
              className={isDuplex ? 'on' : ''}
              onClick={() => update({ voiceEngine: 'duplex' })}
              title="True Full-Duplex voice mode (Fish Realtime1-Mini ATD + Thinker + S2-Pro)"
            >
              <span className={`dot ${duplexReady ? 'ok' : duplex?.state === 'starting' ? 'warn' : 'off'}`} />
              Full-Duplex
            </button>
          </div>
          {persona}
          {!isDuplex && (() => {
            const order: ThinkingLevel[] = ['off', 'low', 'high', 'xhigh'];
            const lvl: ThinkingLevel = prefs.thinkingLevel ?? (prefs.thinking ? 'low' : 'off');
            const next = order[(order.indexOf(lvl) + 1) % order.length];
            return (
              <button
                className={`chip ${lvl !== 'off' ? 'on' : ''}`}
                onClick={() => update({ thinkingLevel: next, thinking: next !== 'off' })}
                title="Cycle Qwen4 reasoning effort: Off → Low (fast voice) → High → XHigh"
              >
                <IconBrain size={14} /> {lvl === 'off' ? 'Think' : `Think · ${lvl}`}
              </button>
            );
          })()}
          {webAvailable && (
            <button
              className={`chip ${prefs.webSearch ? 'on' : ''}`}
              onClick={() => update({ webSearch: !prefs.webSearch })}
              title="Toggle web search via local MCP (SearXNG + Firecrawl)"
            >
              <IconGlobe size={14} /> Web
            </button>
          )}
          {toolkitTools.length > 0 && (
            <button
              className={`chip ${prefs.scriptsEnabled !== false ? 'on' : ''}`}
              onClick={() => update({ scriptsEnabled: !(prefs.scriptsEnabled !== false) })}
              title="Toggle local agent toolkit (Python scripts, live weather, clock, workspace files)"
            >
              <IconTerminal size={14} /> Scripts
            </button>
          )}
          {isDuplex ? (
            <>
              {duplexReady ? (
                <span className="pill">
                  <span className="dot ok" />
                  Live · {formatCallTime(callSec)}
                </span>
              ) : (
                <span className="pill muted">
                  <span className={`dot ${duplex?.state === 'starting' ? 'warn' : 'off'}`} />
                  {duplex?.state === 'starting' ? 'Starting…' : 'Offline'}
                </span>
              )}
              {lastLatencyMs !== null && duplexReady && (
                <span className="pill muted" title="Turn commit to first audio">
                  {lastLatencyMs < 1000 ? `${lastLatencyMs} ms` : `${(lastLatencyMs / 1000).toFixed(1)}s`}
                </span>
              )}
            </>
          ) : (
            <>
              <span className="pill"><span className={`dot ${ttsReady ? 'ok' : 'off'}`} />{ttsReady ? ttsLabel : 'TTS offline'}</span>
              <span className="pill muted">{prefs.model || 'no model'} · {hearing}</span>
            </>
          )}
          {turns > 0 && <span className="pill muted">{turns} turn{turns > 1 ? 's' : ''}</span>}
          {!isDuplex && context}
        </div>
        <div className="voice-top-actions">
          <button
            className={`icon-btn lg ${showCc ? 'active' : ''}`}
            onClick={() => update({ voiceCaptions: !showCc })}
            title={showCc ? 'Hide live captions (C)' : 'Show live captions (C)'}
          >
            <IconCaptions />
          </button>
          <div className="voice-devices">
            <button className={`icon-btn lg ${showDevices ? 'active' : ''}`} onClick={() => setShowDevices(!showDevices)} title="Microphone & speaker">
              <IconHeadphones />
            </button>
            {showDevices && (
              <div className="voice-devices-pop">
                <h4>Audio devices</h4>
                <DevicePicker prefs={prefs} update={update} compact micInUse={micLabel} />
              </div>
            )}
          </div>
          <button className="icon-btn lg" onClick={onClose} title="End voice mode (Esc)"><IconX /></button>
        </div>
      </div>

      <div className="voice-body">
        <div className="voice-stage">
          <div className="voice-center">
            <button className={`orb state-${state}`} onClick={onOrb} aria-label={label}>
              <canvas ref={canvas} />
            </button>
            <div className={`voice-state ${state === 'thinking' || activeTool ? 'shimmer' : ''}`}>
              {activeTool && <IconGlobe size={15} className="spin-slow" />}
              <span>{label}</span>
            </div>
            {isDuplex && fillerWhisper && <div className="voice-whisper">“{fillerWhisper}”</div>}
            {lastAsst?.error && <div className="voice-err">{lastAsst.error}</div>}
            {isDuplex && !duplexReady && (
              <div className="voice-warn">
                {duplex?.state === 'starting'
                  ? (duplex.message || 'Loading ATD + Thinker EXL3 + S2-Pro…')
                  : (duplex?.message || 'Fish Full-Duplex server isn’t running yet.')}
                {duplex?.state !== 'starting' && (
                  <button className="btn primary sm" onClick={onStartDuplex}>Start Full-Duplex</button>
                )}
              </div>
            )}
            {!isDuplex && !ttsReady && (
              <div className="voice-warn">
                Replies will appear as text only — the TTS server isn't running.
                <button className="btn sm" onClick={onStartTts}>Start TTS</button>
              </div>
            )}
            {!showCc && !lastAsst?.error && msgs.length === 0 && (
              <div className="voice-empty-hint">
                {isDuplex
                  ? 'True full-duplex with ATD turn detection. Talk naturally or interrupt mid-sentence anytime.'
                  : mode === 'tap'
                    ? 'Talk as long as you like. Tap the orb or press Space to send.'
                    : 'Just start talking. Say “end conversation” or “goodbye” to hang up.'}
              </div>
            )}
          </div>

          {isDuplex ? (
            <div className="turn-modes">
              <span className="turn-hint">Semantic ATD turn-taking · instant barge-in enabled</span>
            </div>
          ) : (
            <div className="turn-modes" role="radiogroup" aria-label="Turn-taking">
              {TURN_MODES.map((m) => (
                <button key={m.id} role="radio" aria-checked={mode === m.id} className={mode === m.id ? 'on' : ''} onClick={() => update({ voiceTurnMode: m.id })} title={m.hint}>
                  {m.name}
                </button>
              ))}
              <span className="turn-hint">{TURN_MODES.find((m) => m.id === mode)?.hint}</span>
            </div>
          )}

          <div className="voice-bottom">
            {!isDuplex && mode === 'tap' && state === 'hearing' && (
              <button className="round-btn send" onClick={() => mic.current?.commit()} title="Send (Space)"><IconSend /></button>
            )}
            {!isDuplex && (
              <button
                className="round-btn"
                onClick={() => lastAsst && void replayMessage(lastAsst)}
                disabled={!lastAsst?.content?.trim() || !ttsReady || !!chat.streamingId}
                title="Replay last message (R)"
              >
                <IconRefresh size={20} />
              </button>
            )}
            <button
              className={`round-btn ${state === 'paused' ? 'off' : ''}`}
              onClick={() => {
                if (isDuplex) {
                  const nextMuted = !duplexMuted.current;
                  duplexMuted.current = nextMuted;
                  duplexRef.current?.setMuted(nextMuted);
                } else {
                  if (state === 'paused') resumeListening();
                  else { mic.current?.pause(true); set('paused'); }
                }
              }}
              disabled={isDuplex && !duplexReady}
              title={state === 'paused' ? 'Unmute' : 'Mute'}
            >
              <IconMic />
              {state === 'paused' && <span className="slash" />}
            </button>
            <button className="round-btn end" onClick={onClose} title="End"><IconX /></button>
          </div>
        </div>

        {showCc && (
          <aside className="voice-cc" aria-label="Live captions">
            <div className="voice-cc-scroll" ref={ccScroll} onScroll={onCcScroll}>
              {msgs.length === 0 ? (
                <div className="cc-empty">
                  <p>{mode === 'tap' ? 'Talk as long as you like, pauses included. Tap the orb or press Space to send.' : 'Just start talking. Pause when you’re done and Parley will answer.'}</p>
                  <p className="cc-sub">Say “end conversation” or “goodbye” anytime to hang up. Scroll here whenever you want to look back.</p>
                </div>
              ) : (
                <div className="cc-track">
                  {msgs.map((m) => {
                    if (m.role === 'user') {
                      const u = userLine(m);
                      const dur = userAudioDuration(m);
                      if (!u && dur === null && !m.voice) return null;
                      return (
                        <div key={m.id} className="cc-turn cc-user">
                          <span className="cc-who">You</span>
                          {u && u !== 'Spoken turn' ? (
                            <p>{u}</p>
                          ) : (
                            <div className="cc-voice-pill">
                              <span className="cc-voice-bars"><i /><i /><i /><i /></span>
                              <span>{dur != null ? `${dur.toFixed(1)}s` : 'Voice'}</span>
                            </div>
                          )}
                        </div>
                      );
                    }
                    const isLatest = m.id === lastAsst?.id;
                    const isSynced = activeCap.owner === m.id && activeCap.chunks.length > 0;
                    const isPlayingThis = isSynced && activeCap.speaking;
                    const lines = isSynced ? activeCap.chunks : toCaptionLines(m.content);
                    const tools = m.toolCalls ?? [];
                    if (!lines.length && !tools.length && !m.error) return null;
                    return (
                      <div key={m.id} className={`cc-turn cc-asst ${isLatest ? 'latest' : 'past-turn'} ${isPlayingThis ? 'playing' : ''}`}>
                        {!isDuplex && !m.pending && m.content.trim() && ttsReady && (
                          <div className="cc-asst-bar">
                            {isPlayingThis ? (
                              <button className="cc-replay-btn on" onClick={() => { interrupt(); resumeListening(); }} title="Stop playback">
                                <IconStop size={11} /> Playing
                              </button>
                            ) : (
                              <button className="cc-replay-btn" onClick={() => void replayMessage(m)} title="Replay with live captions">
                                <IconVolume size={12} /> Replay
                              </button>
                            )}
                          </div>
                        )}
                        {tools.length > 0 && (
                          <div className="cc-search-list">
                            {tools.map((tc) => (
                              <div key={tc.id} className={`cc-search ${tc.status === 'running' ? 'running' : ''}`}>
                                <div className="cc-search-head">
                                  {MEMORY_TOOL_NAMES.has(tc.name)
                                    ? <IconBrain size={12} />
                                    : TOOLKIT_TOOL_NAMES.has(tc.name)
                                      ? <IconTerminal size={12} />
                                      : <IconGlobe size={12} className={tc.status === 'running' ? 'spin-slow' : ''} />}
                                  <span className={tc.status === 'running' ? 'shimmer' : ''}>
                                    {formatToolCaption(tc)}
                                  </span>
                                  {tc.durationMs != null && <span className="cc-search-ms">{(tc.durationMs / 1000).toFixed(1)}s</span>}
                                </div>
                                {tc.sources && tc.sources.length > 0 && (
                                  <div className="cc-sources">
                                    {tc.sources.slice(0, 4).map((s) => (
                                      <a key={s.url} href={s.url} target="_blank" rel="noreferrer noopener" title={s.title}>
                                        {s.host}
                                      </a>
                                    ))}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                        {m.error ? (
                          <p className="cc-line err">{m.error}</p>
                        ) : (
                          lines.map((line, i) => {
                            let cls = 'cc-line';
                            let isActive = false;
                            if (isSynced && activeCap.speaking) {
                              if (i < activeCap.activeIndex) cls += ' past';
                              else if (i === activeCap.activeIndex) { cls += ' active'; isActive = true; }
                              else cls += ' upcoming';
                            } else if (isLatest) {
                              cls += m.pending ? ' active' : ' settled';
                              if (m.pending && i === lines.length - 1) isActive = true;
                            } else {
                              cls += ' past';
                            }
                            return (
                              <p key={i} ref={isActive ? activeLine : undefined} className={cls}>
                                {line}
                              </p>
                            );
                          })
                        )}
                        {m.interrupted && <span className="cc-interrupted">interrupted</span>}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            {ccDetached && (
              <button className="cc-jump" onClick={snapCcLive}>
                <IconArrowDown size={13} /> Live
              </button>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
