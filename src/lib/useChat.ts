import { useCallback, useEffect, useRef, useState } from 'react';
import type { Attachment, Conversation, CustomPersona, Message, OpenAiTool, Prefs, ToolCallRecord, TtsModel } from '../types';
import { api } from './api';
import { migrateLegacy, store, uid } from './db';
import { streamChat, toApiMessages, type ApiMessage, type StreamResult } from './llm';
import { SentenceChunker, speaker, stripNoTts, type SpeakOptions } from './speech';
import { CHATTERBOX_LANGS, KOKORO_LANGS, ZONOS3_LANGS } from './lang';
import { FISH_PROSODY_PROMPT, SPEECH_MARKUP_PROMPT, TOOLKIT_PROMPT, WEB_SEARCH_PROMPT, WEB_SEARCH_VOICE_PROMPT } from './prefs';
import { parseAsrSource, transcribe as runAsr, type AsrSource } from './asr';
import { personaPrompt, resolvePersona, type PersonaRef } from './personas';

const MAX_TOOL_ROUNDS = 4;

function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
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

const MEMORY_TOOL_NAMES = new Set(['memory_save', 'memory_forget', 'memory_recall']);
const TOOLKIT_TOOL_NAMES = new Set(['get_current_time', 'get_system_stats', 'render_chart', 'get_weather', 'run_python', 'list_workspace_files']);

/** Facts about the current setup that the chat logic needs (provided by App). */
export interface ChatEnv {
  /** does the selected LLM accept audio input? null = unknown */
  nativeAudio: boolean | null;
  /** transcriber to use when none is configured, e.g. 'tts:cohere-asr2-nano' */
  defaultAsr: string;
  /** installed audio.cpp model ids */
  ttsModels: string[];
  /** full audio.cpp model metadata */
  ttsModelInfo?: TtsModel[];
  /** available local MCP tools (SearXNG, Firecrawl, etc.) */
  mcpTools?: OpenAiTool[];
  /** built-in persistent memory tools */
  memoryTools?: OpenAiTool[];
  /** built-in local agent toolkit tools (Python scripts, live weather, clock, workspace) */
  toolkitTools?: OpenAiTool[];
  /** user-created custom personas stored in SQLite */
  customPersonas?: CustomPersona[];
}

export function ttsOptions(p: Prefs, installed?: string[], modelInfo?: TtsModel[]): SpeakOptions {
  const info = modelInfo?.find((m) => m.id === p.ttsModel);
  const turbo = p.ttsModel.includes('turbo');
  const builtin = info?.builtinVoices ?? [];
  const hasBuiltin = builtin.length > 0;
  const cloning = info ? info.cloning : !turbo && p.ttsModel !== 'pocket-tts';
  const fallback = p.ttsFallbackModel && p.ttsFallbackModel !== p.ttsModel && (!installed || installed.includes(p.ttsFallbackModel)) ? p.ttsFallbackModel : undefined;
  let voice: string | undefined;
  if (hasBuiltin) {
    voice = builtin.includes(p.ttsVoice) ? p.ttsVoice : (info?.defaultVoice ?? builtin[0]);
  } else if (cloning) {
    voice = p.ttsVoice && !p.ttsVoice.includes('_') ? p.ttsVoice : 'default';
  }
  const isFish = info?.family === 'fish_audio' || p.ttsModel.startsWith('fish');
  const keepTags = turbo || isFish;
  const primaryLangs =
    turbo || p.ttsModel === 'pocket-tts' ? ['en']
    : p.ttsModel === 'kokoro' ? KOKORO_LANGS
    : p.ttsModel === 'zonos3' ? ZONOS3_LANGS
    : p.ttsModel === 'chatterbox' ? CHATTERBOX_LANGS
    : null; // Fish Audio S2 Pro & OmniVoice handle 80+ / 600+ languages natively
  return {
    model: p.ttsModel,
    voice,
    language: p.ttsLanguage,
    keepTags,
    primaryLangs,
    fallbackModel: fallback,
    fallbackVoice: cloning ? (voice ?? 'default') : 'default',
    streaming: !!info?.streaming,
    sampleRate: info?.sampleRate,
  };
}

/** Speak an already-finished message from the start (replays instantly from cache when available). */
export function speakText(text: string, owner: string, p: Prefs, installed?: string[], modelInfo?: TtsModel[]) {
  const opts = ttsOptions(p, installed, modelInfo);
  const sig = `${opts.model}|${opts.voice ?? ''}|${opts.language ?? ''}`;
  if (speaker.replayCached(owner, sig)) return;
  speaker.stop();
  const c = new SentenceChunker();
  for (const s of [...c.push(stripNoTts(text)), ...c.flush()]) speaker.enqueue(s, opts, owner);
}

function resolveAsr(p: Prefs, e: ChatEnv): AsrSource | null {
  return parseAsrSource(p.asrSource) ?? parseAsrSource(e.defaultAsr);
}

function deriveTitle(msgs: Message[]): string {
  const u = msgs.find((m) => m.role === 'user');
  const txt = u?.content.trim();
  if (txt) return txt.replace(/\s+/g, ' ').slice(0, 60);
  const a = msgs.find((m) => m.role === 'assistant' && m.content);
  const first = a?.content.replace(/<\/?no_tts>/gi, '').replace(/[#*_`>]/g, '').split(/(?<=[.!?])\s/)[0]?.trim();
  if (first) return (u?.attachments?.some((x) => x.kind === 'audio') ? '🎙 ' : '') + first.slice(0, 56);
  return 'New chat';
}

export interface SendArgs {
  text: string;
  attachments?: Attachment[];
  speak?: boolean;
  voice?: boolean;
  /** explicit persona for creating a new conversation (e.g. from the Personas workspace) */
  persona?: PersonaRef;
  /** called right after ASR transcribes a voice turn; return true to consume & skip LLM */
  onVoiceTranscript?: (transcript: string) => boolean;
}

export function useChat(prefs: Prefs, onError: (msg: string) => void, env: ChatEnv) {
  const envRef = useRef(env);
  envRef.current = env;
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [streamingId, setStreamingId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const convsRef = useRef(convs);
  convsRef.current = convs;
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const dirty = useRef(new Set<string>());
  /** Frozen memory snapshot per (convId:personaId) so KV prefix caching stays 100% hot within a conversation */
  const frozenMemoryRef = useRef<Map<string, string>>(new Map());

  const streamingRef = useRef<string | null>(null);
  streamingRef.current = streamingId;

  /** Pull the conversation list from the server and merge it with local state. */
  const sync = useCallback(async () => {
    let list: Conversation[];
    try { list = await store.list(); } catch { return; }
    const busyConv = streamingRef.current
      ? convsRef.current.find((c) => c.messages.some((m) => m.id === streamingRef.current))?.id
      : undefined;
    const toReload: string[] = [];
    setConvs((cs) => {
      const local = new Map(cs.map((c) => [c.id, c]));
      const out: Conversation[] = [];
      for (const s of list) {
        const l = local.get(s.id);
        local.delete(s.id);
        if (!l) { out.push({ ...s, messages: [], loaded: false }); continue; }
        if (dirty.current.has(s.id) || s.id === busyConv) { out.push(l); continue; }
        if (s.updatedAt > l.updatedAt) {
          if (l.loaded) toReload.push(s.id);
          out.push({ ...l, ...s, messages: l.messages });
        } else {
          out.push({ ...l, title: s.title, pinned: s.pinned, searchText: s.searchText, messageCount: s.messageCount, persona: s.persona ?? l.persona });
        }
      }
      // keep unsaved local conversations; drop ones deleted elsewhere
      for (const l of local.values()) if (dirty.current.has(l.id) || Date.now() - l.updatedAt < 15_000) out.push(l);
      return out.sort((a, b) => b.updatedAt - a.updatedAt);
    });
    for (const id of toReload) {
      store.get(id).then((full) => setConvs((cs) => cs.map((c) => (c.id === id ? { ...full, loaded: true } : c)))).catch(() => {});
    }
  }, []);

  useEffect(() => {
    migrateLegacy()
      .catch(() => 0)
      .then(sync)
      .finally(() => setLoaded(true));
    const onFocus = () => { if (document.visibilityState === 'visible') void sync(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [sync]);

  /** Returns the full conversation, fetching its messages from the server if needed. */
  const ensureLoaded = useCallback(async (id: string): Promise<Conversation | undefined> => {
    const c = convsRef.current.find((x) => x.id === id);
    if (!c || c.loaded) return c;
    const full: Conversation = { ...(await store.get(id)), loaded: true };
    setConvs((cs) => cs.map((x) => (x.id === id ? full : x)));
    convsRef.current = convsRef.current.map((x) => (x.id === id ? full : x));
    return full;
  }, []);

  const select = useCallback((id: string | null) => {
    setActiveId(id);
    if (id) ensureLoaded(id).catch((e) => onError(`Could not load conversation: ${(e as Error).message}`));
  }, [ensureLoaded, onError]);

  // debounced persistence to SQLite
  useEffect(() => {
    if (!dirty.current.size) return;
    const t = setTimeout(() => {
      for (const id of [...dirty.current]) {
        const c = convsRef.current.find((x) => x.id === id);
        dirty.current.delete(id);
        if (c?.loaded) {
          store.put({ ...c, messages: c.messages.map((m) => ({ ...m, pending: false })) }).catch((e) => {
            dirty.current.add(id);
            onError(`Saving failed: ${(e as Error).message}`);
          });
        }
      }
    }, 500);
    return () => clearTimeout(t);
  }, [convs, onError]);

  const mutate = useCallback((id: string, fn: (c: Conversation) => Conversation, save = true) => {
    if (save) dirty.current.add(id);
    setConvs((cs) => cs.map((c) => (c.id === id ? fn(c) : c)));
  }, []);

  const patchMsg = useCallback(
    (convId: string, msgId: string, patch: Partial<Message>, save = true) =>
      mutate(convId, (c) => ({ ...c, messages: c.messages.map((m) => (m.id === msgId ? { ...m, ...patch } : m)) }), save),
    [mutate],
  );

  const generate = useCallback(
    async (convId: string, history: Message[], opts: { speak?: boolean; voice?: boolean; onVoiceTranscript?: (transcript: string) => boolean }) => {
      const p = prefsRef.current;
      const asst: Message = { id: uid(), role: 'assistant', content: '', createdAt: Date.now(), pending: true, model: p.model, voice: opts.voice };
      mutate(convId, (c) => ({ ...c, messages: [...history, asst], updatedAt: Date.now() }));
      if (!p.endpointId || !p.model) {
        patchMsg(convId, asst.id, { pending: false, error: 'No model selected. Pick a model at the top, or add an endpoint in Settings → Connections.' });
        return null;
      }
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      setStreamingId(asst.id);
      const e = envRef.current;
      const persona = convsRef.current.find((c) => c.id === convId)?.persona ?? p.defaultPersona;
      const pMeta = resolvePersona(persona.id, e.customPersonas);
      const effectivePrefs = pMeta.voice ? { ...p, ttsVoice: pMeta.voice } : p;
      const tts = ttsOptions(effectivePrefs, e.ttsModels, e.ttsModelInfo);
      if (opts.speak) speaker.stop();
      const webTools = p.webSearch && e.mcpTools?.length ? e.mcpTools : [];
      const kitTools = p.scriptsEnabled !== false && e.toolkitTools?.length ? e.toolkitTools : [];
      const memTools = pMeta.memoryEnabled && e.memoryTools?.length ? e.memoryTools : [];
      const activeTools = [...webTools, ...kitTools, ...memTools];
      const webActive = webTools.length > 0;
      const allToolCalls: ToolCallRecord[] = [];
      const prevReasonings: string[] = [];
      let latest = { content: '', reasoning: '' };
      let raf = 0;
      const combinedReasoning = (cur: string) => [...prevReasonings, cur].filter((x) => x.trim()).join('\n\n');
      const flush = () => {
        raf = 0;
        patchMsg(
          convId,
          asst.id,
          {
            content: latest.content,
            reasoning: combinedReasoning(latest.reasoning) || undefined,
            ...(allToolCalls.length ? { toolCalls: [...allToolCalls] } : {}),
          },
          false,
        );
      };
      // Models without audio input get voice clips as transcripts.
      const audioAsText = p.speechInput === 'transcribe' || (p.speechInput === 'auto' && e.nativeAudio !== true);
      // Put ONLY the date in the system prompt so vLLM's KV prefix cache stays 100% warm all day
      // (putting the clock time at byte 0 busted the 30K-token cache every 15 min -> 8s TTFT spikes!).
      // Live clock time is appended only to the latest outgoing user turn below.
      const now = new Date();
      const dateStr = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      const timeStr = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      let memorySnapshot = '';
      if (pMeta.memoryEnabled) {
        const cacheKey = `${convId}:${pMeta.id}`;
        const cached = frozenMemoryRef.current.get(cacheKey);
        if (cached !== undefined) {
          memorySnapshot = cached;
        } else {
          try {
            const b = await api.memoryBundle(pMeta.id, pMeta.name);
            memorySnapshot = b.snapshot || '';
            frozenMemoryRef.current.set(cacheKey, memorySnapshot);
          } catch { /* best effort */ }
        }
      }
      const sysParts = [`Today is ${dateStr}.`, personaPrompt(persona, p.systemPrompt, webActive, e.customPersonas)];
      if (memorySnapshot) sysParts.push(memorySnapshot);
      if (opts.voice) {
        sysParts.push(p.voiceSystemPrompt + (audioAsText ? " The user's speech is transcribed automatically, so expect occasional recognition errors." : ''));
      }
      if (webActive) {
        sysParts.push(opts.voice || opts.speak ? `${WEB_SEARCH_PROMPT}\n${WEB_SEARCH_VOICE_PROMPT}` : WEB_SEARCH_PROMPT);
      }
      if (kitTools.length > 0) sysParts.push(TOOLKIT_PROMPT);
      // only when the reply will be spoken — in text chats the note is irrelevant and can bias the model
      if (p.speechMarkup && opts.speak) sysParts.push(SPEECH_MARKUP_PROMPT);
      if (opts.speak && (p.ttsModel.startsWith('fish') || e.ttsModelInfo?.find((m) => m.id === p.ttsModel)?.family === 'fish_audio')) {
        sysParts.push(FISH_PROSODY_PROMPT);
      }
      const sys = sysParts.filter((s) => s.trim()).join('\n\n');
      const thinkingLevel = p.thinkingLevel ?? (p.thinking ? 'low' : 'off');
      const thinking = thinkingLevel !== 'off';
      const isHeavyGpuTts = !['kokoro', 'pocket-tts'].includes(p.ttsModel);
      // Streaming TTS (e.g. Fish S2 Pro SSE PCM) emits audio in ~180 ms, so a short 400 ms hold
      // lets Qwen4 finish brief replies uncontested while starting long replies in ~600 ms.
      const deferLimitMs = tts.streaming ? 400 : 1200;
      try {
        let hist = history;
        if (audioAsText && hist.some((m) => m.attachments?.some((a) => a.kind === 'audio' && !a.transcript))) {
          const src = resolveAsr(p, e);
          if (!src) throw new Error("This model can't hear audio and no transcriber is set up. Pick one in Settings → Voice & TTS → Speech input.");
          hist = await transcribeHistory(convId, hist, src, p.asrLanguage, ac.signal);
          if (opts.onVoiceTranscript) {
            const lastUser = hist[hist.length - 1];
            const spokenText = (lastUser?.attachments ?? []).filter((a) => a.kind === 'audio').map((a) => a.transcript ?? '').join(' ').trim();
            if (spokenText && opts.onVoiceTranscript(spokenText)) {
              // Voice command handled (e.g. "end conversation") — remove this command turn cleanly.
              const prevMsgs = history.slice(0, -1);
              if (prevMsgs.length === 0) {
                setConvs((cs) => cs.filter((c) => c.id !== convId));
                setActiveId((a) => (a === convId ? null : a));
                store.remove(convId).catch(() => {});
              } else {
                mutate(convId, (c) => ({ ...c, messages: prevMsgs }));
              }
              return null;
            }
          }
        }
        const isQwen = /qwen/i.test(p.model);
        const sampling = isQwen
          ? thinking
            ? { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0.0, presence_penalty: 0.0, repetition_penalty: 1.0 }
            : { temperature: 0.7, top_p: 0.80, top_k: 20, min_p: 0.0, presence_penalty: 1.5, repetition_penalty: 1.0 }
          : {
              temperature: p.temperature,
              top_p: p.topP,
              ...(p.topK > 0 ? { top_k: p.topK } : {}),
            };
        const apiMessages: ApiMessage[] = toApiMessages(hist, sys, audioAsText);
        // Attach current clock time to the latest outgoing user turn (not as a mid-conversation
        // role:"system" message, which strict Jinja templates like Qwen3.5/Fish Thinker reject),
        // keeping all earlier turns + system prompt 100% KV-prefix-cached.
        const lastOut = apiMessages[apiMessages.length - 1];
        if (lastOut?.role === 'user') {
          const stamp = `[Local time: ${timeStr}]`;
          if (typeof lastOut.content === 'string') {
            lastOut.content = `${stamp}\n${lastOut.content}`;
          } else if (Array.isArray(lastOut.content)) {
            lastOut.content = [{ type: 'text', text: stamp }, ...lastOut.content];
          }
        }
        let finalResult: StreamResult | null = null;

        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          const chunker = opts.speak ? new SentenceChunker() : null;
          let spoken = 0;
          let answerT0 = 0;
          let deferTts = opts.speak && isHeavyGpuTts;
          let bridgeFlushed = false;
          latest = { content: '', reasoning: '' };

          const feed = (content: string, force = false) => {
            if (!chunker) return;
            const speakable = stripNoTts(content);
            if (speakable.length <= spoken) return;
            if (!answerT0) answerT0 = performance.now();
            if (deferTts && !force) {
              if (performance.now() - answerT0 < deferLimitMs) return;
              deferTts = false;
            }
            const delta = speakable.slice(spoken);
            spoken = speakable.length;
            for (const s of chunker.push(delta)) speaker.enqueue(s, tts, asst.id);
          };

          const allowToolsThisRound = activeTools.length > 0 && round < MAX_TOOL_ROUNDS - 1;
          const body: Record<string, unknown> = {
            model: p.model,
            messages: apiMessages,
            ...sampling,
            ...(p.maxTokens > 0 ? { max_tokens: p.maxTokens } : {}),
            ...(allowToolsThisRound ? { tools: activeTools, tool_choice: 'auto' } : {}),
            // always explicit: Qwen4 accepts enable_thinking + reasoning_effort (off | low | high | xhigh)
            chat_template_kwargs: isQwen
              ? { enable_thinking: thinking, reasoning_effort: thinkingLevel }
              : { enable_thinking: thinking },
          };

          const r = await streamChat({
            endpointId: p.endpointId,
            body,
            signal: ac.signal,
            onUpdate: (content, reasoning) => {
              latest = { content, reasoning };
              if (!raf) raf = requestAnimationFrame(flush);
              feed(content);
            },
            onToolCallDelta: () => {
              // The LLM finished its spoken bridge phrase and is now emitting a tool call:
              // flush the bridge to TTS immediately so it plays while the web search runs on CPU/network!
              if (chunker && !bridgeFlushed && latest.content.trim()) {
                bridgeFlushed = true;
                feed(latest.content, true);
                for (const s of chunker.flush()) speaker.enqueue(s, tts, asst.id);
              }
            },
          });
          cancelAnimationFrame(raf);
          raf = 0;

          if (r.toolCalls.length > 0 && allowToolsThisRound) {
            if (chunker && !bridgeFlushed && r.content.trim()) {
              bridgeFlushed = true;
              feed(r.content, true);
              for (const s of chunker.flush()) speaker.enqueue(s, tts, asst.id);
            }
            if (r.reasoning.trim()) prevReasonings.push(r.reasoning.trim());

            const preamble = r.content.trim() || undefined;
            const roundRecords: ToolCallRecord[] = r.toolCalls.map((tc, idx) => {
              const parsed = parseToolArgs(tc.function.arguments);
              return {
                id: tc.id,
                name: tc.function.name,
                label: formatToolLabel(tc.function.name, parsed),
                args: parsed,
                status: 'running',
                ...(idx === 0 && preamble ? { preamble } : {}),
              };
            });
            allToolCalls.push(...roundRecords);
            latest = { content: '', reasoning: '' };
            patchMsg(
              convId,
              asst.id,
              {
                content: '',
                reasoning: combinedReasoning('') || undefined,
                toolCalls: [...allToolCalls],
              },
              false,
            );

            apiMessages.push({
              role: 'assistant',
              content: r.content || null,
              tool_calls: r.toolCalls,
            });

            const results = await Promise.all(
              roundRecords.map(async (rec) => {
                try {
                  const res = MEMORY_TOOL_NAMES.has(rec.name)
                    ? await api.memoryToolCall(pMeta.id, rec.name, rec.args, ac.signal)
                    : TOOLKIT_TOOL_NAMES.has(rec.name)
                      ? await api.toolkitCall(rec.name, rec.args, ac.signal)
                      : await api.mcpCall(rec.name, rec.args, ac.signal);
                  rec.status = res.ok ? 'done' : 'error';
                  rec.durationMs = res.durationMs;
                  rec.sources = res.sources;
                  if (!res.ok) rec.error = res.error ?? 'Tool call failed';
                  patchMsg(convId, asst.id, { toolCalls: [...allToolCalls] }, false);
                  return { rec, content: res.content };
                } catch (err) {
                  if (ac.signal.aborted) throw err;
                  const msg = (err as Error).message || 'Tool call failed';
                  rec.status = 'error';
                  rec.error = msg;
                  patchMsg(convId, asst.id, { toolCalls: [...allToolCalls] }, false);
                  return { rec, content: `Tool error: ${msg}` };
                }
              }),
            );

            for (const { rec, content } of results) {
              apiMessages.push({ role: 'tool', tool_call_id: rec.id, name: rec.name, content });
            }
            continue;
          }

          if (chunker) {
            feed(r.content, true);
            for (const s of chunker.flush()) speaker.enqueue(s, tts, asst.id);
          }
          finalResult = r;
          const fullReasoning = combinedReasoning(r.reasoning);
          patchMsg(convId, asst.id, {
            content: r.content,
            reasoning: fullReasoning || undefined,
            toolCalls: allToolCalls.length ? [...allToolCalls] : undefined,
            stats: r.stats,
            pending: false,
            error: !r.content && !fullReasoning ? 'The model returned an empty response.' : undefined,
          });
          break;
        }
        return finalResult;
      } catch (e) {
        cancelAnimationFrame(raf);
        const fullReasoning = combinedReasoning(latest.reasoning);
        if (ac.signal.aborted) {
          patchMsg(convId, asst.id, {
            content: latest.content,
            reasoning: fullReasoning || undefined,
            toolCalls: allToolCalls.length ? [...allToolCalls] : undefined,
            pending: false,
          });
        } else {
          patchMsg(convId, asst.id, {
            content: latest.content,
            reasoning: fullReasoning || undefined,
            toolCalls: allToolCalls.length ? [...allToolCalls] : undefined,
            pending: false,
            error: (e as Error).message,
          });
          if (opts.speak) speaker.stop();
        }
        return null;
      } finally {
        if (abortRef.current === ac) abortRef.current = null;
        setStreamingId((s) => (s === asst.id ? null : s));
        mutate(convId, (c) => (c.title === 'New chat' ? { ...c, title: deriveTitle(c.messages) } : c));
      }
    },
    [mutate, patchMsg],
  );

  /** Transcribe every untranscribed clip in `hist`, saving transcripts into the conversation. */
  async function transcribeHistory(convId: string, hist: Message[], src: AsrSource, lang: string, signal: AbortSignal): Promise<Message[]> {
    const out: Message[] = [];
    for (const m of hist) {
      if (!m.attachments?.some((a) => a.kind === 'audio' && !a.transcript)) { out.push(m); continue; }
      const atts: Attachment[] = [];
      for (const a of m.attachments) {
        if (a.kind !== 'audio' || a.transcript) { atts.push(a); continue; }
        patchMsg(convId, m.id, { attachments: m.attachments.map((x) => (x.id === a.id ? { ...x, transcript: '…' } : x)) }, false);
        const text = await runAsr(a.data, src, lang, signal);
        atts.push({ ...a, transcript: text || '(no speech detected)' });
      }
      const nm = { ...m, attachments: atts };
      patchMsg(convId, m.id, { attachments: atts });
      out.push(nm);
    }
    return out;
  }

  const send = useCallback(
    async (a: SendArgs) => {
      let conv = activeId ? await ensureLoaded(activeId) : undefined;
      if (!conv) {
        conv = { id: uid(), title: 'New chat', createdAt: Date.now(), updatedAt: Date.now(), messages: [], loaded: true, persona: a.persona ?? prefsRef.current.defaultPersona };
        convsRef.current = [conv, ...convsRef.current];
        const nc = conv;
        setConvs((cs) => [nc, ...cs]);
        setActiveId(nc.id);
      }
      const user: Message = { id: uid(), role: 'user', content: a.text, attachments: a.attachments?.length ? a.attachments : undefined, createdAt: Date.now(), voice: a.voice };
      return generate(conv.id, [...conv.messages, user], { speak: a.speak, voice: a.voice, onVoiceTranscript: a.onVoiceTranscript });
    },
    [activeId, generate, ensureLoaded],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
    speaker.stop();
  }, []);

  const regenerate = useCallback(
    (msgId: string) => {
      const conv = convsRef.current.find((c) => c.id === activeId);
      if (!conv) return;
      const i = conv.messages.findIndex((m) => m.id === msgId);
      if (i < 0) return;
      void generate(conv.id, conv.messages.slice(0, i), { speak: prefsRef.current.autoSpeak, voice: conv.messages[i].voice });
    },
    [activeId, generate],
  );

  const editAndResend = useCallback(
    (msgId: string, text: string) => {
      const conv = convsRef.current.find((c) => c.id === activeId);
      if (!conv) return;
      const i = conv.messages.findIndex((m) => m.id === msgId);
      if (i < 0) return;
      const edited = { ...conv.messages[i], content: text };
      void generate(conv.id, [...conv.messages.slice(0, i), edited], { speak: prefsRef.current.autoSpeak });
    },
    [activeId, generate],
  );

  const transcribe = useCallback(
    async (msgId: string, attId: string) => {
      const p = prefsRef.current;
      const conv = convsRef.current.find((c) => c.id === activeId);
      const msg = conv?.messages.find((m) => m.id === msgId);
      const att = msg?.attachments?.find((a) => a.id === attId);
      if (!conv || !msg || !att) return;
      const setAtt = (patch: Partial<Attachment>) =>
        patchMsg(conv.id, msgId, { attachments: msg.attachments!.map((a) => (a.id === attId ? { ...a, ...patch } : a)) });
      setAtt({ transcript: '…' });
      try {
        const e = envRef.current;
        // the current model if it can hear, otherwise the configured transcriber
        const src: AsrSource | null = e.nativeAudio ? { kind: 'llm', endpointId: p.endpointId, model: p.model } : resolveAsr(p, e);
        if (!src) throw new Error('no transcriber available — set one in Settings → Voice & TTS');
        const text = await runAsr(att.data, src, p.asrLanguage);
        setAtt({ transcript: text || '(no speech detected)' });
      } catch (e) {
        setAtt({ transcript: undefined });
        onError(`Transcription failed: ${(e as Error).message}`);
      }
    },
    [activeId, patchMsg, onError],
  );

  /** Change the active chat's persona (applies from the next reply on). */
  const setPersona = useCallback((ref: PersonaRef) => {
    if (activeId) mutate(activeId, (c) => ({ ...c, persona: ref }));
  }, [activeId, mutate]);

  /**
   * Remove the last user turn and its (possibly unfinished) reply from the active chat.
   * Voice mode uses this when you keep talking before the reply starts: both clips are resent as one turn.
   */
  const retractLastTurn = useCallback(() => {
    if (!activeId) return;
    mutate(activeId, (c) => {
      const m = [...c.messages];
      if (m[m.length - 1]?.role === 'assistant') m.pop();
      if (m[m.length - 1]?.role === 'user') m.pop();
      return { ...c, messages: m };
    });
  }, [activeId, mutate]);

  const newChat = useCallback(() => {
    stop();
    setActiveId(null);
  }, [stop]);

  const remove = useCallback((id: string) => {
    setConvs((cs) => cs.filter((c) => c.id !== id));
    setActiveId((a) => (a === id ? null : a));
    store.remove(id).catch(() => {});
  }, []);

  const rename = useCallback((id: string, title: string) => mutate(id, (c) => ({ ...c, title })), [mutate]);
  const togglePin = useCallback((id: string) => mutate(id, (c) => ({ ...c, pinned: !c.pinned })), [mutate]);
  const clearAll = useCallback(() => {
    setConvs([]);
    setActiveId(null);
    store.clear().catch(() => {});
  }, []);

  /** Ensure there is an active loaded conversation and return its id (used by Full-Duplex mode). */
  const ensureConversation = useCallback(async (personaOverride?: PersonaRef): Promise<string> => {
    let conv = activeId ? await ensureLoaded(activeId) : undefined;
    if (!conv) {
      conv = {
        id: uid(),
        title: 'New chat',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
        loaded: true,
        persona: personaOverride ?? prefsRef.current.defaultPersona,
      };
      convsRef.current = [conv, ...convsRef.current];
      const nc = conv;
      setConvs((cs) => [nc, ...cs]);
      setActiveId(nc.id);
    }
    return conv.id;
  }, [activeId, ensureLoaded]);

  /** Insert or update a message directly (used by Full-Duplex Realtime turns to persist into SQLite). */
  const upsertMessage = useCallback((convId: string, msg: Message, save = true) => {
    mutate(
      convId,
      (c) => {
        const idx = c.messages.findIndex((m) => m.id === msg.id);
        const messages = idx === -1 ? [...c.messages, msg] : c.messages.map((m, i) => (i === idx ? msg : m));
        const nextTitle = c.title === 'New chat' && !msg.pending ? deriveTitle(messages) : c.title;
        return { ...c, messages, updatedAt: Date.now(), title: nextTitle };
      },
      save,
    );
  }, [mutate]);

  const active = convs.find((c) => c.id === activeId) ?? null;
  return {
    convs, active, activeId, loaded, streamingId,
    setActiveId: select, send, stop, setPersona, retractLastTurn, regenerate, editAndResend, transcribe, newChat, remove, rename, togglePin, clearAll,
    ensureConversation, upsertMessage,
  };
}

export type Chat = ReturnType<typeof useChat>;
