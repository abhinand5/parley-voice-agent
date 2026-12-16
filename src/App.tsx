import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ContextMeter, contextInfo } from './components/ContextMeter';
import { parseAsrSource } from './lib/asr';
import { setPreferredDevices } from './lib/devices';
import { PersonaPicker } from './components/PersonaPicker';
import { PersonaManager, type PersonaManagerLaunch } from './components/PersonaManager';
import type { PersonaRef } from './lib/personas';
import type { Attachment, BridgeSettings, CustomPersona, DuplexStatus, Endpoint, EndpointStatus, McpStatus, MemoryBundle, Message, OpenAiTool, ThinkingLevel, TtsStatus } from './types';
import { api } from './lib/api';
import { usePrefs } from './lib/prefs';
import { speakText, useChat } from './lib/useChat';
import { speaker } from './lib/speech';
import { Sidebar } from './components/Sidebar';
import { ModelPicker } from './components/ModelPicker';
import { MessageItem } from './components/MessageItem';
import { Composer, type ComposerHandle } from './components/Composer';
import { VoiceMode } from './components/VoiceMode';
import { Settings, type SettingsTab } from './components/Settings';
import { IconArrowDown, IconBrain, IconCheck, IconEdit, IconMic, IconPaperclip, IconPlus, IconSidebar, IconUsers, IconVolume, IconVolumeOff, IconWave, IconX } from './components/Icons';

interface Toast { id: number; msg: string; kind: 'error' | 'ok' | 'info' }

const TTS_NAMES: Record<string, string> = {
  'fish-s2-pro': 'Fish S2 Pro',
  kokoro: 'Kokoro 82M',
  'pocket-tts': 'PocketTTS',
  zonos3: 'ZONOS3-Mini',
  chatterbox: 'Chatterbox',
  'chatterbox-turbo': 'Chatterbox Turbo',
  omnivoice: 'OmniVoice',
};

export default function App() {
  const [prefs, update] = usePrefs();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const lastToast = useRef<{ msg: string; at: number }>({ msg: '', at: 0 });
  const toast = useCallback((msg: string, kind: 'error' | 'ok' | 'info' = 'info') => {
    const now = Date.now();
    if (lastToast.current.msg === msg && now - lastToast.current.at < 3500) return;
    lastToast.current = { msg, at: now };
    const id = now + Math.random();
    setToasts((t) => [...t.slice(-2), { id, msg, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 6000 : 3500);
  }, []);
  const toastError = useCallback((m: string) => toast(m, 'error'), [toast]);

  const [bridge, setBridge] = useState<BridgeSettings | null>(null);
  const [statuses, setStatuses] = useState<Record<string, EndpointStatus>>({});
  const [tts, setTts] = useState<TtsStatus | null>(null);
  const [duplex, setDuplex] = useState<DuplexStatus | null>(null);
  const [mcp, setMcp] = useState<McpStatus | null>(null);
  const [mcpTools, setMcpTools] = useState<OpenAiTool[]>([]);
  const [memoryTools, setMemoryTools] = useState<OpenAiTool[]>([]);
  const [toolkitTools, setToolkitTools] = useState<OpenAiTool[]>([]);
  const [customPersonas, setCustomPersonas] = useState<CustomPersona[]>([]);
  const [personaModal, setPersonaModal] = useState<PersonaManagerLaunch | null>(null);
  const [personaBundle, setPersonaBundle] = useState<MemoryBundle | null>(null);

  // what the chat logic needs to know about models: audio input, transcriber, installed TTS models
  const status = statuses[prefs.endpointId];
  const canAudio = status?.modalities ? !!status.modalities.audio : null;
  const canVision = status?.modalities ? !!status.modalities.vision : null;
  const installedTts = useMemo(() => (tts?.models ?? []).filter((m) => m.installed && m.task !== 'asr').map((m) => m.id), [tts]);
  const asrModels = useMemo(() => (tts?.models ?? []).filter((m) => m.installed && m.task === 'asr').map((m) => m.id), [tts]);
  const audioLlms = useMemo(
    () => (bridge?.endpoints ?? []).flatMap((e) => (statuses[e.id]?.ok && statuses[e.id]?.modalities?.audio ? statuses[e.id].models.map((m) => ({ endpoint: e, model: m })) : [])),
    [bridge, statuses],
  );
  const defaultAsr = asrModels[0] ? `tts:${asrModels[0]}` : audioLlms[0] ? `llm:${audioLlms[0].endpoint.id}|${audioLlms[0].model}` : '';
  const chat = useChat(prefs, toastError, { nativeAudio: canAudio, defaultAsr, ttsModels: installedTts, ttsModelInfo: tts?.models ?? [], mcpTools, memoryTools, toolkitTools, customPersonas });
  const [voices, setVoices] = useState<string[]>([]);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [voiceMode, setVoiceMode] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 900);
  const [dragging, setDragging] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);

  // speaker → re-render for per-message speak buttons
  const speakingOwner = useSyncExternalStore(
    (cb) => speaker.subscribe(cb),
    () => (speaker.busy ? speaker.owner : null),
  );
  useEffect(() => { speaker.onError = toastError; }, [toastError]);
  useEffect(() => setPreferredDevices(prefs.audioInputId, prefs.audioOutputId), [prefs.audioInputId, prefs.audioOutputId]);

  // theme
  useEffect(() => {
    const root = document.documentElement;
    if (prefs.theme === 'system') delete root.dataset.theme;
    else root.dataset.theme = prefs.theme;
  }, [prefs.theme]);

  // ---- endpoints ----
  const refreshEndpoints = useCallback(async () => {
    try {
      const r = await api.endpointStatus();
      setStatuses(Object.fromEntries(r.endpoints.map((s) => [s.id!, s])));
    } catch { /* bridge down */ }
  }, []);
  useEffect(() => {
    api.settings().then(setBridge).catch(() => toast('Cannot reach the Parley bridge server. Is `npm start` running?', 'error'));
    void refreshEndpoints();
    const i = setInterval(refreshEndpoints, 30_000);
    return () => clearInterval(i);
  }, [refreshEndpoints, toast]);

  const saveEndpoints = useCallback(async (eps: Endpoint[]) => {
    try {
      setBridge(await api.saveEndpoints(eps));
      await refreshEndpoints();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }, [refreshEndpoints, toast]);

  // auto-select a working endpoint/model
  useEffect(() => {
    const eps = bridge?.endpoints ?? [];
    const cur = statuses[prefs.endpointId];
    if (cur?.ok && cur.models.includes(prefs.model)) return;
    if (cur?.ok && cur.models.length) return update({ model: cur.models[0] });
    if (cur && !cur.ok && prefs.endpointId) {
      const alt = eps.map((e) => statuses[e.id]).find((s) => s?.ok);
      if (alt?.id) update({ endpointId: alt.id, model: alt.models[0] ?? '' });
      return;
    }
    if (!prefs.endpointId || !eps.some((e) => e.id === prefs.endpointId)) {
      const first = eps.map((e) => statuses[e.id]).find((s) => s?.ok);
      if (first?.id) update({ endpointId: first.id, model: first.models[0] ?? '' });
    }
  }, [bridge, statuses, prefs.endpointId, prefs.model, update]);

  // ---- TTS & Full-Duplex ----
  const refreshTts = useCallback(async () => {
    try { setTts(await api.ttsStatus()); } catch { setTts(null); }
  }, []);
  const refreshDuplex = useCallback(async () => {
    try { setDuplex(await api.duplexStatus()); } catch { setDuplex(null); }
  }, []);
  const refreshMcp = useCallback(async () => {
    try {
      const [st, tl] = await Promise.all([api.mcpStatus(), api.mcpTools()]);
      setMcp(st);
      setMcpTools(tl.tools ?? []);
    } catch {
      setMcp(null);
      setMcpTools([]);
    }
  }, []);
  const refreshVoices = useCallback(async () => {
    try { setVoices((await api.voices()).voices); } catch { /* ignore */ }
  }, []);
  const refreshPersonas = useCallback(async () => {
    try { setCustomPersonas((await api.personas()).personas ?? []); } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    void refreshTts();
    void refreshDuplex();
    void refreshVoices();
    void refreshMcp();
    void refreshPersonas();
    void api.memoryTools().then((r) => setMemoryTools(r.tools ?? [])).catch(() => {});
    void api.toolkitTools().then((r) => setToolkitTools(r.tools ?? [])).catch(() => {});
    const i = setInterval(() => {
      void refreshTts();
      void refreshDuplex();
    }, 5000);
    return () => clearInterval(i);
  }, [refreshTts, refreshDuplex, refreshVoices, refreshMcp, refreshPersonas]);
  const ttsReady = tts?.state === 'running' || tts?.state === 'external';
  const duplexReady = duplex?.state === 'running' || duplex?.state === 'external';
  // make sure the chosen TTS model exists
  useEffect(() => {
    if (!tts?.models.length) return;
    if (!installedTts.includes(prefs.ttsModel) && installedTts[0]) update({ ttsModel: installedTts[0] });
  }, [tts, installedTts, prefs.ttsModel, update]);

  const startTts = useCallback(async () => {
    toast('Starting audio.cpp…');
    const s = await api.ttsStart().catch((e) => { toast(e.message, 'error'); return null; });
    if (s?.state === 'error') toast(s.message, 'error');
    else if (s) toast('TTS ready', 'ok');
    void refreshTts();
  }, [refreshTts, toast]);

  const startDuplex = useCallback(async () => {
    toast('Starting Fish Full-Duplex stack (~45s)…');
    const s = await api.duplexStart().catch((e) => { toast(e.message, 'error'); return null; });
    if (s?.state === 'error') toast(s.message, 'error');
    else if (s?.state === 'running' || s?.state === 'external') toast('Full-Duplex ready', 'ok');
    void refreshDuplex();
  }, [refreshDuplex, toast]);

  // ---- workspace & chat actions ----
  const workspace = prefs.workspace ?? 'chats';
  const customIds = useMemo(() => new Set(customPersonas.map((p) => p.id)), [customPersonas]);
  const activeCustomPersona = useMemo(() => {
    if (!customPersonas.length) return null;
    const fromConv = chat.active?.persona?.id ? customPersonas.find((p) => p.id === chat.active?.persona?.id) : null;
    if (fromConv) return fromConv;
    return customPersonas.find((p) => p.id === prefs.activeCustomPersonaId) ?? customPersonas[0];
  }, [customPersonas, chat.active?.persona?.id, prefs.activeCustomPersonaId]);

  // Keep Persona Hub memory preview fresh whenever selected custom persona changes or after modal/call closes
  useEffect(() => {
    if (workspace !== 'personas' || !activeCustomPersona) {
      setPersonaBundle(null);
      return;
    }
    let stale = false;
    void api.memoryBundle(activeCustomPersona.id, activeCustomPersona.name).then((b) => {
      if (!stale) setPersonaBundle(b);
    }).catch(() => {});
    return () => { stale = true; };
  }, [workspace, activeCustomPersona, personaModal, voiceMode]);

  const switchWorkspace = useCallback((w: 'chats' | 'personas') => {
    update({ workspace: w });
    const curPid = chat.active?.persona?.id ?? '';
    if (w === 'chats' && customIds.has(curPid)) {
      chat.newChat();
    } else if (w === 'personas' && !customIds.has(curPid)) {
      chat.newChat();
    }
  }, [update, chat, customIds]);

  const ctxInfo = contextInfo(chat.active?.messages ?? [], status?.ctx ?? null);
  const chatDefaultPersona = customIds.has(prefs.defaultPersona.id) ? { id: 'assistant' } : prefs.defaultPersona;
  const persona: PersonaRef =
    workspace === 'personas' && activeCustomPersona
      ? { id: activeCustomPersona.id }
      : (chat.active?.persona && !customIds.has(chat.active.persona.id) ? chat.active.persona : chatDefaultPersona);

  const cycleThinking = useCallback(() => {
    const order: ThinkingLevel[] = ['off', 'low', 'high', 'xhigh'];
    const cur: ThinkingLevel = prefs.thinkingLevel ?? (prefs.thinking ? 'low' : 'off');
    const next = order[(order.indexOf(cur) + 1) % order.length];
    update({ thinkingLevel: next, thinking: next !== 'off' });
  }, [prefs.thinkingLevel, prefs.thinking, update]);

  const onPersona = useCallback((ref: PersonaRef) => {
    if (customIds.has(ref.id)) {
      update({ workspace: 'personas', activeCustomPersonaId: ref.id });
      chat.newChat();
      return;
    }
    chat.setPersona(ref);
    update({ defaultPersona: ref });
  }, [chat, update, customIds]);
  const hearsVia = prefs.speechInput === 'transcribe' ? 'asr' : prefs.speechInput === 'native' || canAudio ? 'native' : 'asr';
  const asrLabel = (() => {
    const src = parseAsrSource(prefs.asrSource) ?? parseAsrSource(defaultAsr);
    return src ? (src.kind === 'tts' ? `${src.model} (audio.cpp)` : src.model) : null;
  })();
  const audioOk = hearsVia === 'native' ? canAudio !== false : !!asrLabel;
  const audioHint =
    hearsVia === 'native'
      ? canAudio === false ? 'Current model reports no audio input — pick a transcriber in Settings → Voice & TTS.' : 'Voice goes straight to the model as audio — no separate speech-to-text.'
      : asrLabel ? `This model can't hear audio, so your voice is transcribed by ${asrLabel} first.` : 'This model can’t hear audio and no transcriber is available.';

  const onSend = useCallback((text: string, attachments: Attachment[]) => {
    void chat.send({ text, attachments, speak: prefs.autoSpeak && ttsReady, persona });
    setAtBottom(true);
  }, [chat, prefs.autoSpeak, ttsReady, persona]);

  const onSpeak = useCallback((m: Message) => {
    if (!ttsReady) { toast('The TTS server is not running. Start it from Settings → Voice.', 'error'); return; }
    speakText(m.content, m.id, prefs, installedTts, tts?.models);
  }, [prefs, ttsReady, toast, installedTts, tts]);

  // ---- scrolling ----
  const msgs = chat.active?.messages ?? [];
  const lastContent = msgs[msgs.length - 1]?.content;
  useEffect(() => {
    const el = scroller.current;
    if (el && atBottom) el.scrollTop = el.scrollHeight;
  }, [msgs.length, lastContent, atBottom, chat.activeId]);
  useEffect(() => setAtBottom(true), [chat.activeId]);

  const hasEndpoint = (bridge?.endpoints.length ?? 0) > 0;
  const llmOk = !!status?.ok && !!prefs.model;
  const openVoice = useCallback(() => {
    if (duplexReady && !llmOk && prefs.voiceEngine !== 'duplex') {
      update({ voiceEngine: 'duplex' });
    }
    setVoiceMode(true);
  }, [duplexReady, llmOk, prefs.voiceEngine, update]);

  // ---- shortcuts ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.shiftKey && e.key.toLowerCase() === 'o') { e.preventDefault(); chat.newChat(); composer.current?.focus(); }
      if (mod && e.key === ',') { e.preventDefault(); setSettingsTab('connections'); }
      if (mod && e.shiftKey && e.key.toLowerCase() === 'v') { e.preventDefault(); openVoice(); }
      if (e.key === 'Escape' && speaker.busy && !voiceMode) speaker.stop();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [chat, voiceMode, openVoice]);

  return (
    <div className={`app ${sidebarOpen ? 'with-sidebar' : ''}`}>
      <Sidebar
        workspace={workspace}
        onWorkspace={switchWorkspace}
        convs={chat.convs}
        activeId={chat.activeId}
        customPersonas={customPersonas}
        activeCustomPersonaId={activeCustomPersona?.id ?? ''}
        onSelectPersona={(id) => {
          update({ workspace: 'personas', activeCustomPersonaId: id });
          chat.newChat();
          if (window.innerWidth <= 900) setSidebarOpen(false);
        }}
        onNewPersona={() => setPersonaModal({ kind: 'new' })}
        onEditPersona={(id, tab) => setPersonaModal({ kind: 'custom', id, tab: tab ?? 'profile' })}
        onOpenUserProfile={() => setPersonaModal({ kind: 'user' })}
        onNewPersonaSession={(id) => {
          update({ workspace: 'personas', activeCustomPersonaId: id });
          chat.newChat();
          composer.current?.focus();
          if (window.innerWidth <= 900) setSidebarOpen(false);
        }}
        open={sidebarOpen}
        onSelect={(id) => {
          const picked = chat.convs.find((c) => c.id === id);
          if (picked?.persona?.id && customIds.has(picked.persona.id)) {
            update({ workspace: 'personas', activeCustomPersonaId: picked.persona.id });
          }
          chat.setActiveId(id);
          if (window.innerWidth <= 900) setSidebarOpen(false);
        }}
        onNew={() => { chat.newChat(); composer.current?.focus(); }}
        onDelete={chat.remove}
        onRename={chat.rename}
        onPin={chat.togglePin}
        onSettings={() => setSettingsTab('connections')}
        footer={
          <button className="foot-status" onClick={() => setSettingsTab('voice')} title="Voice & Full-Duplex servers">
            <span className={`dot ${duplexReady || ttsReady ? 'ok' : duplex?.state === 'starting' || tts?.state === 'starting' ? 'warn' : 'off'}`} />
            <span>
              {duplexReady
                ? 'Full-Duplex · live'
                : duplex?.state === 'starting'
                  ? 'Duplex starting…'
                  : ttsReady
                    ? TTS_NAMES[prefs.ttsModel] ?? prefs.ttsModel
                    : tts?.state === 'starting'
                      ? 'TTS starting…'
                      : 'Voice offline'}
            </span>
          </button>
        }
      />
      {sidebarOpen && <div className="scrim" onClick={() => setSidebarOpen(false)} />}

      <main
        className="main"
        onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
        onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
        onDrop={(e) => { e.preventDefault(); setDragging(false); if (e.dataTransfer.files.length) composer.current?.addFiles(e.dataTransfer.files); }}
      >
        <header className="topbar">
          <button className="icon-btn" onClick={() => setSidebarOpen(!sidebarOpen)} title="Toggle sidebar"><IconSidebar /></button>
          {workspace === 'personas' ? (
            activeCustomPersona ? (
              <>
                <button
                  className="pill persona-pill"
                  onClick={() => chat.newChat()}
                  title="Return to persona overview"
                >
                  <span className="persona-dot" style={{ background: activeCustomPersona.color }} />
                  <b>{activeCustomPersona.name}</b>
                  {activeCustomPersona.voice && <span className="muted">· {activeCustomPersona.voice}</span>}
                </button>
                <button
                  className="btn ghost sm"
                  onClick={() => setPersonaModal({ kind: 'custom', id: activeCustomPersona.id, tab: 'memory' })}
                  title="View & edit persistent memory"
                >
                  <IconBrain size={14} /> Memory
                  {personaBundle ? ` (${personaBundle.persona.length})` : ''}
                </button>
                <button
                  className="icon-btn sm"
                  onClick={() => setPersonaModal({ kind: 'custom', id: activeCustomPersona.id, tab: 'profile' })}
                  title={`Edit ${activeCustomPersona.name}`}
                >
                  <IconEdit size={15} />
                </button>
              </>
            ) : (
              <span className="pill muted"><IconUsers size={14} /> Personas</span>
            )
          ) : (
            <>
              {duplexReady && !llmOk ? (
                <button className="pill" onClick={() => setSettingsTab('voice')} title="Fish Realtime1-Mini Full-Duplex active · click to manage">
                  <span className="dot ok" />
                  Fish Realtime1-Mini · Full-Duplex
                </button>
              ) : (
                <ModelPicker
                  endpoints={bridge?.endpoints ?? []}
                  statuses={statuses}
                  endpointId={prefs.endpointId}
                  model={prefs.model}
                  onPick={(endpointId, model) => update({ endpointId, model })}
                  onManage={() => setSettingsTab('connections')}
                />
              )}
              <PersonaPicker
                value={persona}
                onChange={onPersona}
                onSwitchToPersonas={() => switchWorkspace('personas')}
              />
            </>
          )}
          <div className="spacer" />
          <button
            className={`icon-btn ${prefs.autoSpeak ? 'active' : ''}`}
            onClick={() => { if (prefs.autoSpeak) speaker.stop(); update({ autoSpeak: !prefs.autoSpeak }); }}
            title={prefs.autoSpeak ? 'Auto-read replies: on' : 'Auto-read replies: off'}
          >
            {prefs.autoSpeak ? <IconVolume /> : <IconVolumeOff />}
          </button>
          <button
            className="talk-btn"
            onClick={openVoice}
            disabled={workspace === 'personas' && !activeCustomPersona}
            title="Voice conversation (Ctrl ⇧ V)"
          >
            <IconWave size={16} />
            {workspace === 'personas' && activeCustomPersona
              ? `Call ${activeCustomPersona.name}`
              : duplexReady ? 'Duplex' : 'Talk'}
          </button>
        </header>

        <div className="scroller" ref={scroller} onScroll={(e) => {
          const el = e.currentTarget;
          setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
        }}>
          {msgs.length === 0 ? (
            workspace === 'personas' ? (
              activeCustomPersona ? (
                <div className="welcome persona-hub">
                  <div className="persona-avatar" style={{ background: activeCustomPersona.color }}>
                    {activeCustomPersona.name.slice(0, 2).toUpperCase()}
                  </div>
                  <h1>{activeCustomPersona.name}</h1>
                  <p className="muted">
                    {activeCustomPersona.blurb ||
                      (activeCustomPersona.memoryEnabled
                        ? 'Dedicated companion with persistent memory across every call.'
                        : 'Dedicated voice persona — ready for full-duplex calls.')}
                  </p>
                  <div className="hub-pills">
                    <span className="pill"><span className={`dot ${duplexReady ? 'ok' : 'off'}`} />{duplexReady ? 'Full-Duplex ready' : 'Duplex offline'}</span>
                    <span className="pill muted">Voice: {activeCustomPersona.voice || 'default'}</span>
                    <span className="pill muted">
                      <IconBrain size={13} />
                      {activeCustomPersona.memoryEnabled
                        ? `${personaBundle?.persona.length ?? 0} memories · ${personaBundle?.episodes.length ?? 0} calls`
                        : 'Memory off'}
                    </span>
                  </div>
                  <div className="starters">
                    <button onClick={openVoice}>
                      <IconWave size={18} />
                      <span>
                        <b>Call {activeCustomPersona.name}</b>
                        <small>{activeCustomPersona.memoryEnabled ? 'Live full-duplex with memory' : 'Live full-duplex voice call'}</small>
                      </span>
                    </button>
                    <button onClick={() => setPersonaModal({ kind: 'custom', id: activeCustomPersona.id, tab: 'memory' })}>
                      <IconBrain size={18} />
                      <span><b>Memory &amp; identity</b><small>Inspect facts, calls &amp; prompt</small></span>
                    </button>
                  </div>
                  {personaBundle && (personaBundle.persona.length > 0 || personaBundle.episodes.length > 0) && (
                    <div className="hub-memory-card">
                      <div className="hub-memory-head">
                        <span>What {activeCustomPersona.name} remembers</span>
                        <button className="link-btn" onClick={() => setPersonaModal({ kind: 'custom', id: activeCustomPersona.id, tab: 'memory' })}>Edit</button>
                      </div>
                      <ul>
                        {personaBundle.persona.slice(0, 4).map((m) => (
                          <li key={m.id}>{m.content}</li>
                        ))}
                        {personaBundle.episodes.slice(0, 2).map((ep) => (
                          <li key={ep.id} className="muted">Last call: {ep.content}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              ) : (
                <div className="welcome persona-hub">
                  <div className="persona-avatar" style={{ background: 'var(--accent)' }}>
                    <IconUsers size={26} />
                  </div>
                  <h1>Your personas</h1>
                  <p className="muted">Create dedicated companions like <b>friend_0</b> with their own voice, personality, and persistent memory — kept completely separate from your regular chats.</p>
                  <button className="btn primary" onClick={() => setPersonaModal({ kind: 'new' })}>
                    <IconPlus size={16} /> Create first persona
                  </button>
                </div>
              )
            ) : (
              <div className="welcome">
              <div className="welcome-logo"><span /><span /><span /><span /><span /></div>
              <h1>{duplexReady ? 'Ready to talk' : "What's on your mind?"}</h1>
              <p className="muted">
                {duplexReady
                  ? 'True full-duplex voice is live — speak naturally, ask anything, or interrupt mid-sentence.'
                  : 'Type, drop a file, or just talk. Your voice goes straight to the model.'}
              </p>
              {duplexReady && !llmOk ? (
                <div className="checklist">
                  <button className="check ok" onClick={() => { update({ voiceEngine: 'duplex' }); setVoiceMode(true); }}>
                    <span className="check-ic"><IconCheck size={14} /></span>
                    <span><b>Fish Realtime1-Mini · Full-Duplex</b><small>ATD semantic turn-taking · 64K context · S2-Pro streaming voice</small></span>
                  </button>
                  <button className={`check ${mcpTools.length > 0 ? 'ok' : ''}`} onClick={() => setSettingsTab('connections')}>
                    <span className="check-ic">{mcpTools.length > 0 ? <IconCheck size={14} /> : '2'}</span>
                    <span><b>Live web tools</b><small>{mcpTools.length > 0 ? 'SearXNG search & Firecrawl scraping active' : 'Configure MCP in Settings'}</small></span>
                  </button>
                </div>
              ) : (
                <div className="checklist">
                  {duplexReady && (
                    <button className="check ok" onClick={() => { update({ voiceEngine: 'duplex' }); setVoiceMode(true); }}>
                      <span className="check-ic"><IconCheck size={14} /></span>
                      <span><b>Full-Duplex live</b><small>Fish Realtime1-Mini · ATD + Thinker EXL3 + S2-Pro</small></span>
                    </button>
                  )}
                  <button className={`check ${llmOk ? 'ok' : ''}`} onClick={() => setSettingsTab('connections')}>
                    <span className="check-ic">{llmOk ? <IconCheck size={14} /> : '1'}</span>
                    <span><b>Language model</b><small>{llmOk ? `${prefs.model}` : hasEndpoint ? 'Endpoint offline — check your server' : 'Connect an endpoint'}</small></span>
                  </button>
                  <button className={`check ${audioOk ? 'ok' : ''}`} onClick={() => setSettingsTab('voice')}>
                    <span className="check-ic">{audioOk ? <IconCheck size={14} /> : '2'}</span>
                    <span><b>Speech input</b><small>{hearsVia === 'native' ? (canAudio ? 'Model hears you directly' : 'Unknown for this server') : asrLabel ? `Transcribed by ${asrLabel}` : 'Needs a transcriber'}</small></span>
                  </button>
                  <button className={`check ${ttsReady ? 'ok' : ''}`} onClick={() => (ttsReady ? setSettingsTab('voice') : void startTts())}>
                    <span className="check-ic">{ttsReady ? <IconCheck size={14} /> : '3'}</span>
                    <span><b>Speech output</b><small>{ttsReady ? `${TTS_NAMES[prefs.ttsModel] ?? prefs.ttsModel} via audio.cpp` : tts?.state === 'starting' ? 'Starting…' : 'Click to start audio.cpp'}</small></span>
                  </button>
                </div>
              )}
              <div className="starters">
                <button onClick={openVoice}><IconWave size={18} /><span><b>{duplexReady ? 'Start full-duplex call' : 'Start a conversation'}</b><small>{duplexReady ? 'True full-duplex, interrupt anytime' : 'Hands-free, talk naturally'}</small></span></button>
                <button onClick={() => composer.current?.focus()}><IconMic size={18} /><span><b>Send a voice note</b><small>Transcribe, translate, summarize</small></span></button>
                <button onClick={() => composer.current?.focus()}><IconPaperclip size={18} /><span><b>Drop in a file</b><small>Images, audio, code, text</small></span></button>
              </div>
            </div>
            )
          ) : (
            <div className="thread">
              {msgs.map((m, i) => (
                <MessageItem
                  key={m.id}
                  msg={m}
                  streaming={chat.streamingId === m.id}
                  speaking={speakingOwner === m.id}
                  isLast={i === msgs.length - 1}
                  onRegenerate={chat.regenerate}
                  onEdit={chat.editAndResend}
                  onSpeak={onSpeak}
                  onStopSpeak={() => speaker.stop()}
                  onTranscribe={chat.transcribe}
                />
              ))}
            </div>
          )}
        </div>

        {!atBottom && msgs.length > 0 && (
          <button className="to-bottom" onClick={() => { setAtBottom(true); scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' }); }}>
            <IconArrowDown size={16} />
          </button>
        )}

        <Composer
          ref={composer}
          streaming={!!chat.streamingId}
          canAudio={audioOk}
          audioHint={audioHint}
          context={<ContextMeter info={ctxInfo} />}
          canVision={canVision}
          thinkingLevel={prefs.thinkingLevel ?? (prefs.thinking ? 'low' : 'off')}
          webSearch={prefs.webSearch}
          webAvailable={mcpTools.length > 0}
          scriptsEnabled={prefs.scriptsEnabled !== false}
          scriptsAvailable={toolkitTools.length > 0}
          sendOnEnter={prefs.sendOnEnter}
          onCycleThinking={cycleThinking}
          onToggleWebSearch={() => update({ webSearch: !prefs.webSearch })}
          onToggleScripts={() => update({ scriptsEnabled: !(prefs.scriptsEnabled !== false) })}
          onSend={onSend}
          onStop={chat.stop}
          onVoiceMode={openVoice}
          onError={toastError}
        />

        {dragging && <div className="drop-overlay"><div><IconPaperclip size={28} /><b>Drop files to attach</b><span>Images · audio · text</span></div></div>}
      </main>

      {voiceMode && (
        <VoiceMode
          prefs={prefs}
          update={update}
          chat={chat}
          maxClipSec={hearsVia === 'native' ? 30 : 120}
          persona={
            workspace === 'personas' && activeCustomPersona ? (
              <span className="pill persona-pill">
                <span className="persona-dot" style={{ background: activeCustomPersona.color }} />
                <span>{activeCustomPersona.name}</span>
              </span>
            ) : (
              <PersonaPicker value={persona} onChange={onPersona} compact />
            )
          }
          personaRef={persona}
          ttsReady={ttsReady}
          ttsLabel={TTS_NAMES[prefs.ttsModel] ?? prefs.ttsModel}
          duplex={duplex}
          duplexReady={duplexReady}
          mcpTools={mcpTools}
          memoryTools={memoryTools}
          toolkitTools={toolkitTools}
          customPersonas={customPersonas}
          webAvailable={mcpTools.length > 0}
          hearing={hearsVia === 'native' ? 'hears audio' : asrLabel ? `ASR: ${asrLabel}` : 'no transcriber'}
          context={<ContextMeter info={ctxInfo} compact />}
          onStartTts={startTts}
          onStartDuplex={startDuplex}
          onSpeak={onSpeak}
          onClose={() => { setVoiceMode(false); chat.stop(); }}
          onVoiceExit={(phrase) => { toast(`Ended voice mode (“${phrase}”)`); setVoiceMode(false); chat.stop(); }}
          onError={toastError}
        />
      )}

      {personaModal && (
        <PersonaManager
          customPersonas={customPersonas}
          voices={voices}
          activePersonaId={activeCustomPersona?.id ?? persona.id}
          initial={personaModal}
          onRefreshPersonas={refreshPersonas}
          onSelectPersona={(id) => {
            update({ workspace: 'personas', activeCustomPersonaId: id });
            chat.newChat();
          }}
          onClose={() => setPersonaModal(null)}
          toast={toast}
        />
      )}

      {settingsTab && (
        <Settings
          tab={settingsTab}
          setTab={setSettingsTab}
          prefs={prefs}
          update={update}
          bridge={bridge}
          statuses={statuses}
          refreshEndpoints={refreshEndpoints}
          saveEndpoints={saveEndpoints}
          tts={tts}
          refreshTts={refreshTts}
          duplex={duplex}
          refreshDuplex={refreshDuplex}
          mcp={mcp}
          refreshMcp={refreshMcp}
          voices={voices}
          refreshVoices={refreshVoices}
          installedTts={installedTts}
          asrModels={asrModels}
          audioLlms={audioLlms}
          defaultAsr={defaultAsr}
          onClearAll={chat.clearAll}
          onClose={() => setSettingsTab(null)}
          toast={toast}
        />
      )}

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            <span>{t.msg}</span>
            <button onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}><IconX size={13} /></button>
          </div>
        ))}
      </div>
    </div>
  );
}
