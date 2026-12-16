import { useEffect, useRef, useState } from 'react';
import type { BridgeSettings, DuplexStatus, Endpoint, EndpointStatus, McpStatus, Prefs, ThinkingLevel, TtsStatus } from '../types';
import { api } from '../lib/api';
import { fileToClip, Mic } from '../lib/audio';
import { uid } from '../lib/db';
import { DEFAULT_VOICE_PROMPT } from '../lib/prefs';
import { speakText } from '../lib/useChat';
import { speaker } from '../lib/speech';
import { transcribe, type AsrSource } from '../lib/asr';
import { routeElement } from '../lib/devices';
import { DevicePicker } from './DevicePicker';
import { IconCheck, IconMic, IconPlay, IconPlus, IconRadar, IconRefresh, IconServer, IconStop, IconTrash, IconUpload, IconWave, IconX } from './Icons';

export type SettingsTab = 'connections' | 'voice' | 'generation' | 'interface';

interface Props {
  tab: SettingsTab;
  setTab: (t: SettingsTab) => void;
  prefs: Prefs;
  update: (p: Partial<Prefs>) => void;
  bridge: BridgeSettings | null;
  statuses: Record<string, EndpointStatus>;
  refreshEndpoints: () => void;
  saveEndpoints: (eps: Endpoint[]) => Promise<void>;
  tts: TtsStatus | null;
  refreshTts: () => void;
  duplex: DuplexStatus | null;
  refreshDuplex: () => void;
  mcp: McpStatus | null;
  refreshMcp: () => void;
  voices: string[];
  refreshVoices: () => void;
  installedTts: string[];
  asrModels: string[];
  audioLlms: { endpoint: Endpoint; model: string }[];
  defaultAsr: string;
  onClearAll: () => void;
  onClose: () => void;
  toast: (m: string, kind?: 'error' | 'ok' | 'info') => void;
}

const LANGS: [string, string][] = [
  ['en', 'English'], ['ar', 'Arabic'], ['da', 'Danish'], ['de', 'German'], ['el', 'Greek'], ['es', 'Spanish'], ['fi', 'Finnish'],
  ['fr', 'French'], ['hi', 'Hindi'], ['it', 'Italian'], ['ko', 'Korean'], ['ms', 'Malay'], ['nl', 'Dutch'], ['no', 'Norwegian'],
  ['pl', 'Polish'], ['pt', 'Portuguese'], ['sv', 'Swedish'], ['sw', 'Swahili'], ['tr', 'Turkish'],
];

const TTS_LABELS: Record<string, string> = {
  'fish-s2-pro': 'Fish Audio S2 Pro (Q4_K) — 80+ langs, voice cloning + real [pause]/[chuckle]/[sigh]/[whisper] tags',
  kokoro: 'Kokoro 82M — 212 MB, 56× RT, crisp US female voices (Heart, Bella, Sarah…)',
  'pocket-tts': 'PocketTTS — 219 MB, 46× RT, natural conversational English (Alba)',
  zonos3: 'ZONOS3-Mini — 1.16 GB, 44.1 kHz studio voice cloning (Zyphra)',
  chatterbox: 'Chatterbox — 19 languages, voice cloning',
  'chatterbox-turbo': 'Chatterbox Turbo — fast, English, built-in voice + [laugh]/[sigh]',
  omnivoice: 'OmniVoice — 600+ languages (Tamil, Telugu…), cloning',
};

const KOKORO_LABELS: Record<string, string> = {
  af_heart: 'Heart · US Female ★ (warm, natural)',
  af_bella: 'Bella · US Female ★ (expressive, clear)',
  af_sarah: 'Sarah · US Female (calm, conversational)',
  af_nicole: 'Nicole · US Female (soft, intimate)',
  af_sky: 'Sky · US Female (bright, friendly)',
  af_nova: 'Nova · US Female (crisp, modern)',
  af_aoede: 'Aoede · US Female (smooth, lyrical)',
  af_jessica: 'Jessica · US Female',
  af_kore: 'Kore · US Female',
  af_river: 'River · US Female',
  af_alloy: 'Alloy · US Female',
  bf_emma: 'Emma · UK Female',
  bf_isabella: 'Isabella · UK Female',
  bf_alice: 'Alice · UK Female',
  bf_lily: 'Lily · UK Female',
  am_michael: 'Michael · US Male',
  am_adam: 'Adam · US Male',
  am_fenrir: 'Fenrir · US Male',
  am_echo: 'Echo · US Male',
  am_liam: 'Liam · US Male',
  am_onyx: 'Onyx · US Male',
  am_puck: 'Puck · US Male',
  bm_george: 'George · UK Male',
  bm_daniel: 'Daniel · UK Male',
  bm_lewis: 'Lewis · UK Male',
};

function formatBuiltinVoice(v: string): string {
  if (KOKORO_LABELS[v]) return KOKORO_LABELS[v];
  const m = v.match(/^([a-z])([fm])_(.+)$/);
  if (!m) return v;
  const reg: Record<string, string> = { a: 'US', b: 'UK', e: 'ES', f: 'FR', h: 'HI', i: 'IT', j: 'JA', p: 'PT', z: 'ZH' };
  const name = m[3][0].toUpperCase() + m[3].slice(1);
  return `${name} · ${reg[m[1]] ?? m[1].toUpperCase()} ${m[2] === 'f' ? 'Female' : 'Male'}`;
}

function sortBuiltinVoices(voices: string[]): string[] {
  const top = ['af_heart', 'af_bella', 'af_sarah', 'af_sky', 'af_nova', 'af_nicole', 'af_aoede', 'af_jessica', 'af_kore', 'af_river', 'af_alloy'];
  const rank = (v: string) => {
    const i = top.indexOf(v);
    if (i !== -1) return i;
    if (v.startsWith('bf_')) return 100;
    if (v.startsWith('am_')) return 200;
    if (v.startsWith('bm_')) return 300;
    return 400;
  };
  return [...voices].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function StatusDot({ ok, warn }: { ok: boolean; warn?: boolean }) {
  return <span className={`dot ${ok ? 'ok' : warn ? 'warn' : 'off'}`} />;
}

function Toggle({ on, onChange, label, hint }: { on: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="row toggle-row">
      <div>
        <div className="row-label">{label}</div>
        {hint && <div className="row-hint">{hint}</div>}
      </div>
      <button className={`switch ${on ? 'on' : ''}`} role="switch" aria-checked={on} onClick={() => onChange(!on)}><span /></button>
    </label>
  );
}

function Slider({ label, hint, value, min, max, step, onChange, fmt }: { label: string; hint?: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; fmt?: (v: number) => string }) {
  return (
    <div className="row slider-row">
      <div className="row-top">
        <div>
          <div className="row-label">{label}</div>
          {hint && <div className="row-hint">{hint}</div>}
        </div>
        <span className="val">{fmt ? fmt(value) : value}</span>
      </div>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </div>
  );
}

// ---------------- Connections ----------------
function Connections({ bridge, statuses, refreshEndpoints, saveEndpoints, mcp, refreshMcp, prefs, update, toast }: Props) {
  const eps = bridge?.endpoints ?? [];
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [reloadingMcp, setReloadingMcp] = useState(false);
  const [scan, setScan] = useState<EndpointStatus[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [edit, setEdit] = useState<Endpoint | null>(null);

  const add = async (baseUrl: string, apiKey: string, nm: string) => {
    setBusy(true);
    try {
      const pr = await api.probe(baseUrl, apiKey);
      if (!pr.ok) {
        toast(`Couldn't reach ${pr.baseUrl}: ${pr.error}`, 'error');
        return;
      }
      if (eps.some((e) => e.baseUrl === pr.baseUrl)) {
        toast('That endpoint is already added.');
        return;
      }
      const ep: Endpoint = { id: uid(), name: nm || `${pr.kind} · ${new URL(pr.baseUrl).host}`, baseUrl: pr.baseUrl, apiKey };
      await saveEndpoints([...eps, ep]);
      if (!prefs.endpointId || !statuses[prefs.endpointId]?.ok) update({ endpointId: ep.id, model: pr.models[0] ?? '' });
      toast(`Connected — ${pr.models.length} model${pr.models.length === 1 ? '' : 's'} found`, 'ok');
      setUrl(''); setKey(''); setName('');
      setScan((s) => s?.filter((x) => x.baseUrl !== pr.baseUrl) ?? null);
    } finally {
      setBusy(false);
    }
  };

  const doScan = async () => {
    setScanning(true);
    try {
      const r = await api.scan();
      const known = new Set(eps.map((e) => e.baseUrl));
      setScan(r.found.filter((f) => !known.has(f.baseUrl)));
    } catch (e) {
      toast(`Scan failed: ${(e as Error).message}`, 'error');
    } finally {
      setScanning(false);
    }
  };

  return (
    <div className="tab-body">
      <section>
        <div className="section-head">
          <h3>LLM endpoints</h3>
          <button className="btn ghost sm" onClick={refreshEndpoints}><IconRefresh size={14} /> Refresh</button>
        </div>
        <p className="muted small">Any OpenAI-compatible server: llama.cpp, Ollama, LM Studio, vLLM, KoboldCpp, LiteLLM… Requests are proxied through Parley, so CORS settings don't matter.</p>
        <div className="ep-list">
          {eps.length === 0 && <div className="empty-card">No endpoints yet. Scan or add one below.</div>}
          {eps.map((e) => {
            const s = statuses[e.id];
            const editing = editId === e.id && edit;
            return (
              <div key={e.id} className={`ep-card ${prefs.endpointId === e.id ? 'selected' : ''}`}>
                {editing ? (
                  <div className="ep-edit">
                    <input value={edit.name} onChange={(x) => setEdit({ ...edit, name: x.target.value })} placeholder="Name" />
                    <input value={edit.baseUrl} onChange={(x) => setEdit({ ...edit, baseUrl: x.target.value })} placeholder="http://127.0.0.1:8080" />
                    <input value={edit.apiKey} onChange={(x) => setEdit({ ...edit, apiKey: x.target.value })} placeholder="API key (optional)" type="password" />
                    <div className="row-actions">
                      <button className="btn ghost sm" onClick={() => setEditId(null)}>Cancel</button>
                      <button className="btn primary sm" onClick={async () => { await saveEndpoints(eps.map((x) => (x.id === e.id ? edit : x))); setEditId(null); }}>Save</button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="ep-main">
                      <div className="ep-title"><StatusDot ok={!!s?.ok} warn={!s} />{e.name}</div>
                      <div className="ep-url">{e.baseUrl}{e.apiKey ? ' · key set' : ''}</div>
                      <div className="ep-tags">
                        {s?.ok ? (
                          <>
                            <span className="tag">{s.kind}</span>
                            <span className="tag">{s.models.length} model{s.models.length === 1 ? '' : 's'}</span>
                            {s.ctx ? <span className="tag">{(s.ctx / 1024).toFixed(0)}k ctx</span> : null}
                            {s.modalities?.vision && <span className="tag accent">vision</span>}
                            {s.modalities?.audio && <span className="tag accent">audio in</span>}
                          </>
                        ) : s ? (
                          <span className="tag danger">offline — {s.error}</span>
                        ) : (
                          <span className="tag">checking…</span>
                        )}
                      </div>
                    </div>
                    <div className="ep-actions">
                      {prefs.endpointId !== e.id && s?.ok && <button className="btn sm" onClick={() => update({ endpointId: e.id, model: s.models[0] ?? '' })}>Use</button>}
                      {prefs.endpointId === e.id && <span className="tag accent"><IconCheck size={12} /> active</span>}
                      <button className="icon-btn sm" title="Edit" onClick={() => { setEditId(e.id); setEdit({ ...e }); }}><IconServer size={15} /></button>
                      <button className="icon-btn sm" title="Remove" onClick={() => saveEndpoints(eps.filter((x) => x.id !== e.id))}><IconTrash size={15} /></button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section>
        <div className="section-head">
          <h3>Discover</h3>
          <button className="btn sm" onClick={doScan} disabled={scanning}><IconRadar size={14} /> {scanning ? 'Scanning…' : 'Scan localhost'}</button>
        </div>
        <p className="muted small">Probes the usual ports (8080 llama.cpp, 11434 Ollama, 1234 LM Studio, 8000 vLLM, 5001 KoboldCpp, …).</p>
        {scan && (scan.length === 0 ? (
          <div className="empty-card">No new servers found.</div>
        ) : (
          <div className="ep-list">
            {scan.map((f) => (
              <div key={f.baseUrl} className="ep-card">
                <div className="ep-main">
                  <div className="ep-title"><StatusDot ok />{f.label ?? f.kind} <span className="muted">:{f.port}</span></div>
                  <div className="ep-url">{f.models.slice(0, 3).join(', ')}{f.models.length > 3 ? ` +${f.models.length - 3}` : ''}</div>
                </div>
                <button className="btn primary sm" disabled={busy} onClick={() => add(f.baseUrl, '', `${f.label ?? f.kind} :${f.port}`)}><IconPlus size={14} /> Add</button>
              </div>
            ))}
          </div>
        ))}
      </section>

      <section>
        <h3>Add manually</h3>
        <div className="form-grid">
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Base URL, e.g. http://192.168.1.20:8080" />
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (optional)" />
          <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="API key (optional)" type="password" />
          <button className="btn primary" disabled={!url.trim() || busy} onClick={() => add(url, key, name)}>{busy ? 'Connecting…' : 'Connect'}</button>
        </div>
      </section>

      <section>
        <div className="section-head">
          <h3>Web search &amp; MCP</h3>
          <button
            className="btn ghost sm"
            disabled={reloadingMcp}
            onClick={async () => {
              setReloadingMcp(true);
              try {
                await api.mcpReload();
                refreshMcp();
                toast('MCP config reloaded', 'ok');
              } catch (e) {
                toast((e as Error).message, 'error');
              } finally {
                setReloadingMcp(false);
              }
            }}
          >
            <IconRefresh size={14} /> {reloadingMcp ? 'Reloading…' : 'Reload'}
          </button>
        </div>
        <p className="muted small">Reads Pi’s MCP config at <code>{mcp?.configPath || '~/.pi/agent/mcp.json'}</code> and exposes direct tools to the LLM when needed.</p>
        <Toggle
          on={prefs.webSearch}
          onChange={(v) => update({ webSearch: v })}
          label="Enable web search"
          hint="Lets the model search via local SearXNG and read pages via local Firecrawl only when live info is needed."
        />
        {mcp?.configError && <div className="msg-error">{mcp.configError}</div>}
        <div className="ep-list" style={{ marginTop: 10 }}>
          {(mcp?.servers ?? []).map((s) => (
            <div key={s.name} className="ep-card">
              <div className="ep-main">
                <div className="ep-title">
                  <StatusDot ok={s.state === 'ready' || s.state === 'stopped'} warn={s.state === 'starting'} />
                  {s.name}
                  <span className="muted" style={{ fontWeight: 400, fontSize: 12 }}>
                    {s.state === 'stopped' ? 'lazy · ready' : s.state}
                  </span>
                </div>
                {s.description && <div className="row-hint">{s.description}</div>}
                <div className="ep-tags" style={{ marginTop: 6 }}>
                  {s.tools.map((t) => <span key={t} className="tag accent">{t}</span>)}
                  {s.error && <span className="tag danger">{s.error}</span>}
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

// ---------------- Voice ----------------
function VoiceTab(props: Props) {
  const { prefs, update, tts, refreshTts, duplex, refreshDuplex, voices, refreshVoices, toast } = props;
  const [busy, setBusy] = useState<string | null>(null);
  const [duplexBusy, setDuplexBusy] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[] | null>(null);
  const [duplexLogs, setDuplexLogs] = useState<string[] | null>(null);
  const [newName, setNewName] = useState('');
  const [rec, setRec] = useState<{ mic: Mic; t0: number } | null>(null);
  const [recT, setRecT] = useState(0);
  const [preview, setPreview] = useState<HTMLAudioElement | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const running = tts?.state === 'running' || tts?.state === 'external';
  const duplexRunning = duplex?.state === 'running' || duplex?.state === 'external';
  const model = tts?.models.find((m) => m.id === prefs.ttsModel);
  const cloning = model?.cloning ?? false;
  const builtinVoices = model?.builtinVoices ?? [];
  const activeBuiltinVoice = builtinVoices.includes(prefs.ttsVoice) ? prefs.ttsVoice : (model?.defaultVoice ?? builtinVoices[0] ?? '');

  useEffect(() => {
    if (!logs) return;
    const i = setInterval(() => api.ttsLogs().then((r) => setLogs(r.lines)).catch(() => {}), 2000);
    return () => clearInterval(i);
  }, [logs]);

  useEffect(() => {
    if (!duplexLogs) return;
    const i = setInterval(() => api.duplexLogs().then((r) => setDuplexLogs(r.lines)).catch(() => {}), 2000);
    return () => clearInterval(i);
  }, [duplexLogs]);

  useEffect(() => {
    if (!rec) return;
    const i = setInterval(() => setRecT((Date.now() - rec.t0) / 1000), 200);
    return () => clearInterval(i);
  }, [rec]);

  useEffect(() => () => { preview?.pause(); }, [preview]);

  const act = async (what: 'start' | 'stop' | 'restart') => {
    setBusy(what);
    try {
      const s = await (what === 'start' ? api.ttsStart() : what === 'stop' ? api.ttsStop() : api.ttsRestart());
      if (s.state === 'error') toast(s.message || 'TTS server failed to start', 'error');
      else if (s.message) toast(s.message);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
      refreshTts();
    }
  };

  const actDuplex = async (what: 'start' | 'stop') => {
    setDuplexBusy(what);
    try {
      const s = await (what === 'start' ? api.duplexStart() : api.duplexStop());
      if (s.state === 'error') toast(s.message || 'Full-Duplex server failed to start', 'error');
      else if (s.message) toast(s.message);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setDuplexBusy(null);
      refreshDuplex();
    }
  };

  const saveClip = async (wavBase64: string) => {
    const name = newName.trim().replace(/\s+/g, '_');
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(name)) {
      toast('Give the voice a name first (letters, digits, - or _).', 'error');
      return;
    }
    try {
      // OmniVoice needs a transcript of the sample to clone from; an audio LLM also handles Tamil etc.
      const llm = props.audioLlms[0];
      const src: AsrSource | null = llm ? { kind: 'llm', endpointId: llm.endpoint.id, model: llm.model } : props.asrModels[0] ? { kind: 'tts', model: props.asrModels[0] } : null;
      let transcript = '';
      if (src) {
        toast('Transcribing the sample…');
        transcript = await transcribe(wavBase64, src, 'auto').catch(() => '');
      }
      await api.saveVoice(name, wavBase64, transcript);
      toast(transcript ? `Voice “${name}” added` : `Voice “${name}” added (no transcript — OmniVoice can't clone it until one is available)`, transcript ? 'ok' : 'info');
      setNewName('');
      refreshVoices();
      update({ ttsVoice: name });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const startRec = async () => {
    const m = new Mic({ mode: 'manual', maxSec: 20, outRate: 24000, onUtterance: (c) => { stopRecWith(m, c.wavBase64); } });
    try {
      await m.open();
      setRec({ mic: m, t0: Date.now() });
      setRecT(0);
    } catch (e) {
      toast(`Microphone unavailable: ${(e as Error).message}`, 'error');
    }
  };
  const stopRecWith = (m: Mic, wav?: string) => {
    const clip = wav ? null : m.stop();
    m.close();
    setRec(null);
    const data = wav ?? clip?.wavBase64;
    if (data) void saveClip(data);
  };

  const play = (name: string) => {
    preview?.pause();
    const a = new Audio(api.voiceUrl(name));
    void routeElement(a).then(() => a.play());
    setPreview(a);
  };

  return (
    <div className="tab-body">
      <section>
        <div className="section-head">
          <h3>audio.cpp server</h3>
          <span className={`pill ${running ? '' : 'muted'}`}><StatusDot ok={running} warn={tts?.state === 'starting'} />{tts?.state ?? 'unknown'}{tts?.backend ? ` · ${tts.backend}` : ''}</span>
        </div>
        <div className="server-card">
          <div className="kv"><span>URL</span><code>{tts?.url}</code></div>
          <div className="kv"><span>Process</span><code>{tts?.managed ? `managed by Parley (pid ${tts.pid})` : tts?.state === 'external' ? 'external' : '—'}</code></div>
          {!tts?.exeFound && <div className="msg-error">audiocpp_server not found — check the audio.cpp folder in data/settings.json.</div>}
          {tts?.message && <div className="row-hint">{tts.message}</div>}
          <div className="row-actions">
            {!running ? (
              <button className="btn primary sm" disabled={!!busy} onClick={() => act('start')}><IconPlay size={13} /> {busy === 'start' ? 'Starting…' : 'Start'}</button>
            ) : (
              <>
                <button className="btn sm" disabled={!!busy} onClick={() => act('restart')}><IconRefresh size={13} /> Restart</button>
                <button className="btn sm" disabled={!!busy || !tts?.managed} onClick={() => act('stop')}><IconStop size={11} /> Stop</button>
              </>
            )}
            <button className="btn ghost sm" onClick={() => (logs ? setLogs(null) : api.ttsLogs().then((r) => setLogs(r.lines)))}>{logs ? 'Hide logs' : 'Logs'}</button>
          </div>
          {logs && <pre className="logs">{logs.slice(-120).join('\n') || '(no output yet)'}</pre>}
        </div>
      </section>

      <section>
        <div className="section-head">
          <h3>Full-Duplex server · Fish Realtime1-Mini</h3>
          <span className={`pill ${duplexRunning ? '' : 'muted'}`}>
            <StatusDot ok={duplexRunning} warn={duplex?.state === 'starting'} />
            {duplex?.state ?? 'unknown'}
            {duplexRunning && duplex?.capacity ? ` · ${duplex.sessions}/${duplex.capacity} calls` : ''}
          </span>
        </div>
        <p className="muted small">Runs ATD INT4-Sparse + Thinker EXL3 4bpw-HQ8 + S2-Pro together for true full-duplex voice with semantic turn-taking and instant barge-in.</p>
        <div className="server-card">
          <div className="kv"><span>URL</span><code>{duplex?.url ?? 'http://127.0.0.1:8795'}</code></div>
          <div className="kv"><span>Process</span><code>{duplex?.managed ? `managed by Parley (pid ${duplex.pid})` : duplex?.state === 'external' ? 'external container' : '—'}</code></div>
          {duplex && !duplex.scriptFound && <div className="msg-error">launch_r9700.sh not found — check duplex.launchScript in data/settings.json.</div>}
          {duplex?.message && <div className="row-hint">{duplex.message}</div>}
          <div className="row-actions">
            {!duplexRunning && duplex?.state !== 'starting' ? (
              <button className="btn primary sm" disabled={!!duplexBusy} onClick={() => actDuplex('start')}>
                <IconPlay size={13} /> {duplexBusy === 'start' ? 'Starting…' : 'Start Full-Duplex'}
              </button>
            ) : (
              <button className="btn sm" disabled={!!duplexBusy} onClick={() => actDuplex('stop')}>
                <IconStop size={11} /> {duplexBusy === 'stop' ? 'Stopping…' : 'Stop'}
              </button>
            )}
            <button className="btn ghost sm" onClick={() => (duplexLogs ? setDuplexLogs(null) : api.duplexLogs().then((r) => setDuplexLogs(r.lines)))}>
              {duplexLogs ? 'Hide logs' : 'Logs'}
            </button>
          </div>
          {duplexLogs && <pre className="logs">{duplexLogs.slice(-120).join('\n') || '(no output yet)'}</pre>}
        </div>
      </section>

      <section>
        <h3>Audio devices</h3>
        <p className="muted small">If a chosen device is unplugged, Parley falls back to the system default and switches back automatically when it reconnects.</p>
        <DevicePicker prefs={prefs} update={update} />
      </section>

      <section>
        <h3>Speech</h3>
        <div className="row">
          <div className="row-label">TTS model</div>
          <div className="radio-cards">
            {(tts?.models ?? []).filter((m) => m.task !== 'asr').map((m) => (
              <button
                key={m.id}
                className={`radio-card ${prefs.ttsModel === m.id ? 'on' : ''}`}
                disabled={!m.installed}
                onClick={() => {
                  const bv = m.builtinVoices ?? [];
                  let nextVoice = prefs.ttsVoice;
                  if (bv.length) {
                    if (!bv.includes(nextVoice)) nextVoice = m.defaultVoice ?? bv[0];
                  } else if (m.cloning) {
                    if (nextVoice && !voices.includes(nextVoice)) nextVoice = '';
                  }
                  update({ ttsModel: m.id, ttsVoice: nextVoice });
                }}
              >
                <b>{m.id}</b>
                <span>{TTS_LABELS[m.id] ?? m.family}{!m.installed ? ' — not downloaded' : ''}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="row">
          <div className="row-label">Language</div>
          <div className="row-hint" style={{ marginBottom: 8 }}>Auto-detect speaks each sentence in its own language, which is handy for language practice with mixed replies.</div>
          <select value={prefs.ttsLanguage} onChange={(e) => update({ ttsLanguage: e.target.value })}>
            <option value="auto">Auto-detect per sentence</option>
            {LANGS.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
            <option value="ta">Tamil</option>
          </select>
        </div>
        <div className="row">
          <div className="row-label">Other languages</div>
          <div className="row-hint" style={{ marginBottom: 8 }}>Languages the main model can't speak (e.g. Tamil with Chatterbox) are handed to this model, keeping the same library voice.</div>
          <select value={prefs.ttsFallbackModel} onChange={(e) => update({ ttsFallbackModel: e.target.value })}>
            <option value="">Off — use the main model anyway</option>
            {props.installedTts.filter((m) => m !== prefs.ttsModel).map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </div>
        <Toggle
          on={prefs.speechMarkup}
          onChange={(v) => update({ speechMarkup: v })}
          label="Native script + unspoken romanization"
          hint="Asks the model to write every language in its own script and wrap romanizations like “kahan hai” in <no_tts> tags: shown muted on screen, skipped by the voice."
        />
        <Toggle on={prefs.autoSpeak} onChange={(v) => update({ autoSpeak: v })} label="Read replies aloud" hint="Speak every assistant reply as it streams, sentence by sentence." />
        {builtinVoices.length > 0 && (
          <div className="row">
            <div className="row-label">Built-in voice</div>
            <div className="row-hint" style={{ marginBottom: 8 }}>Studio-grade preset voices built into {model?.id}. Try Heart, Bella, Sarah, or Sky for natural American English.</div>
            <select value={activeBuiltinVoice} onChange={(e) => update({ ttsVoice: e.target.value })}>
              {sortBuiltinVoices(builtinVoices).map((v) => (
                <option key={v} value={v}>{formatBuiltinVoice(v)}</option>
              ))}
            </select>
          </div>
        )}
        <div className="row-actions">
          <button className="btn sm" disabled={!running} onClick={() => (speaker.busy ? speaker.stop() : speakText('Hello! This is how I sound. Pretty natural for something running entirely on your own machine, right?', 'test', prefs, props.installedTts, tts?.models))}>
            <IconWave size={14} /> Test voice
          </button>
        </div>
      </section>

      <section className={cloning ? '' : 'disabled-section'}>
        <div className="section-head">
          <h3>Voice library</h3>
          {!cloning && <span className="tag">{builtinVoices.length ? 'Uses built-in voices above' : `Not for ${prefs.ttsModel}`}</span>}
        </div>
        <p className="muted small">Chatterbox and OmniVoice clone any voice from a 5–20 second clean sample. Files live in <code>{tts?.voiceDir}</code>.</p>
        <div className="voice-list">
          {voices.map((v) => (
            <div key={v} className={`voice-item ${prefs.ttsVoice === v || (!prefs.ttsVoice && v === 'default') ? 'on' : ''}`}>
              <button className="icon-btn sm" onClick={() => play(v)} title="Preview sample"><IconPlay size={13} /></button>
              <button className="voice-name" onClick={() => update({ ttsVoice: v === 'default' ? '' : v })}>{v}</button>
              {v !== 'default' && (
                <button className="icon-btn sm" title="Delete" onClick={async () => { await api.deleteVoice(v); if (prefs.ttsVoice === v) update({ ttsVoice: '' }); refreshVoices(); }}><IconTrash size={14} /></button>
              )}
            </div>
          ))}
        </div>
        <div className="add-voice">
          <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="New voice name" />
          {rec ? (
            <button className="btn danger sm" onClick={() => stopRecWith(rec.mic)}><IconStop size={11} /> Stop · {recT.toFixed(0)}s</button>
          ) : (
            <button className="btn sm" onClick={startRec} disabled={!newName.trim()}><IconMic size={14} /> Record</button>
          )}
          <button className="btn sm" onClick={() => fileRef.current?.click()} disabled={!newName.trim()}><IconUpload size={14} /> Upload</button>
          <input ref={fileRef} type="file" accept="audio/*" hidden onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            try {
              const clip = await fileToClip(f, 24000, 20);
              await saveClip(clip.wavBase64);
            } catch (err) { toast(`Could not decode audio: ${(err as Error).message}`, 'error'); }
          }} />
        </div>
      </section>

      <section>
        <h3>Speech input</h3>
        <p className="muted small">Models like Gemma hear your voice directly. Text-only models (Qwen, Llama…) need it transcribed first.</p>
        <div className="seg" style={{ marginBottom: 12 }}>
          {([['auto', 'Auto'], ['native', 'Always send audio'], ['transcribe', 'Always transcribe']] as const).map(([v, l]) => (
            <button key={v} className={prefs.speechInput === v ? 'on' : ''} onClick={() => update({ speechInput: v })}>{l}</button>
          ))}
        </div>
        <div className="row">
          <div className="row-label">Transcriber</div>
          <div className="row-hint" style={{ marginBottom: 8 }}>
            Used whenever the chat model can't hear audio. An audio-capable LLM (Gemma) also handles languages the audio.cpp models don't, like Tamil, but it has to be loaded.
          </div>
          <select value={prefs.asrSource} onChange={(e) => update({ asrSource: e.target.value })}>
            <option value="">Automatic{props.defaultAsr ? ` (${props.defaultAsr.replace(/^tts:/, '').replace(/^llm:[^|]*\|/, '')})` : ' — none available'}</option>
            {props.asrModels.map((m) => <option key={m} value={`tts:${m}`}>{m} · audio.cpp</option>)}
            {props.audioLlms.map(({ endpoint, model }) => (
              <option key={endpoint.id + model} value={`llm:${endpoint.id}|${model}`}>{model} · {endpoint.name}</option>
            ))}
          </select>
        </div>
        <div className="row">
          <div className="row-label">Spoken language</div>
          <div className="row-hint" style={{ marginBottom: 8 }}>Hint for audio.cpp transcribers. Auto-detect works well; fix it if short phrases get misrecognized.</div>
          <select value={prefs.asrLanguage} onChange={(e) => update({ asrLanguage: e.target.value })}>
            <option value="auto">Auto-detect</option>
            {LANGS.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
          </select>
        </div>
      </section>

      <section>
        <h3>Voice mode</h3>
        <div className="row">
          <div className="row-label">Voice engine</div>
          <div className="row-hint" style={{ marginBottom: 8 }}>Switchable live inside Voice mode too. Full-Duplex streams continuous audio to Fish Realtime1-Mini with ATD barge-in.</div>
          <div className="seg">
            {([['standard', 'Standard (Turn-based)'], ['duplex', 'Full-Duplex (Fish Realtime1-Mini)']] as const).map(([v, l]) => (
              <button key={v} className={prefs.voiceEngine === v ? 'on' : ''} onClick={() => update({ voiceEngine: v })}>{l}</button>
            ))}
          </div>
        </div>
        <div className="row">
          <div className="row-label">Turn-taking</div>
          <div className="row-hint" style={{ marginBottom: 8 }}>Also switchable inside voice mode. In every mode, if you keep talking before the reply starts, both parts are merged into one turn.</div>
          <div className="seg">
            {([['quick', 'Quick'], ['patient', 'Patient'], ['tap', 'Tap to send']] as const).map(([v, l]) => (
              <button key={v} className={prefs.voiceTurnMode === v ? 'on' : ''} onClick={() => update({ voiceTurnMode: v })}>{l}</button>
            ))}
          </div>
        </div>
        <Slider label="Quick: end-of-turn pause" hint="How long a pause ends your turn in Quick mode." value={prefs.vadSilenceMs} min={400} max={2500} step={50} onChange={(v) => update({ vadSilenceMs: v })} fmt={(v) => `${(v / 1000).toFixed(2)}s`} />
        <Slider label="Patient: end-of-turn pause" hint="Long enough to think mid-sentence without being cut off." value={prefs.vadPatientMs} min={1500} max={6000} step={100} onChange={(v) => update({ vadPatientMs: v })} fmt={(v) => `${(v / 1000).toFixed(1)}s`} />
        <Slider label="Mic sensitivity" hint="Raise it if quiet speech isn't picked up; lower it in noisy rooms." value={prefs.vadSensitivity} min={0} max={1} step={0.05} onChange={(v) => update({ vadSensitivity: v })} fmt={(v) => `${Math.round(v * 100)}%`} />
        <Toggle on={prefs.bargeIn} onChange={(v) => update({ bargeIn: v })} label="Interrupt by talking" hint="Keep listening while the assistant speaks. Use headphones, or echo may trigger it." />
        <div className="row">
          <div className="row-top">
            <div className="row-label">Voice-mode instructions</div>
            <button className="link-btn" onClick={() => update({ voiceSystemPrompt: DEFAULT_VOICE_PROMPT })}>Reset</button>
          </div>
          <textarea rows={4} value={prefs.voiceSystemPrompt} onChange={(e) => update({ voiceSystemPrompt: e.target.value })} />
        </div>
      </section>
    </div>
  );
}

// ---------------- Generation ----------------
function Generation({ prefs, update }: Props) {
  return (
    <div className="tab-body">
      <section>
        <h3>Custom persona</h3>
        <p className="muted small">
          Personas (Tutor, Language partner, Therapist…) are picked per chat from the top bar. This text is used when you pick <b>Custom</b>. In voice mode, the voice-mode instructions (Settings → Voice & TTS) are added after it.
        </p>
        <textarea rows={8} value={prefs.systemPrompt} placeholder="You are a helpful assistant who…" onChange={(e) => update({ systemPrompt: e.target.value })} />
      </section>
      <section>
        <h3>Sampling</h3>
        <p className="muted small">For Qwen models, Parley automatically applies the official recipe per mode: <b>Thinking</b> (<code>T=1.0, top_p=0.95, top_k=20, min_p=0, pp=0, rp=1</code>) and <b>Non-thinking / Voice</b> (<code>T=0.7, top_p=0.80, top_k=20, min_p=0, pp=1.5, rp=1</code>).</p>
        <Slider label="Temperature" value={prefs.temperature} min={0} max={2} step={0.05} onChange={(v) => update({ temperature: v })} fmt={(v) => v.toFixed(2)} />
        <Slider label="Top-p" value={prefs.topP} min={0} max={1} step={0.01} onChange={(v) => update({ topP: v })} fmt={(v) => v.toFixed(2)} />
        <Slider label="Top-k" hint="0 = let the server decide" value={prefs.topK} min={0} max={200} step={1} onChange={(v) => update({ topK: v })} fmt={(v) => (v ? String(v) : 'server')} />
        <div className="row-actions">
          <button className="btn ghost sm" onClick={() => update({ temperature: 0.7, topP: 0.8, topK: 20 })}>Qwen4 chat (0.7 / 0.80 / 20)</button>
          <button className="btn ghost sm" onClick={() => update({ temperature: 1.0, topP: 0.95, topK: 20 })}>Qwen4 think (1.0 / 0.95 / 20)</button>
          <button className="btn ghost sm" onClick={() => update({ temperature: 1.0, topP: 0.95, topK: 64 })}>Gemma (1.0 / 0.95 / 64)</button>
        </div>
        <Slider label="Max tokens" hint="0 = let the server decide" value={prefs.maxTokens} min={0} max={8192} step={128} onChange={(v) => update({ maxTokens: v })} fmt={(v) => (v ? String(v) : '∞')} />
        <div className="row">
          <div className="row-label">Thinking level</div>
          <div className="row-hint" style={{ marginBottom: 8 }}>Qwen4 reasoning effort. <b>Low</b> is best for fast voice replies; <b>High</b> / <b>XHigh</b> for deep reasoning.</div>
          <div className="seg">
            {([['off', 'Off'], ['low', 'Low'], ['high', 'High'], ['xhigh', 'XHigh']] as [ThinkingLevel, string][]).map(([v, l]) => {
              const cur = prefs.thinkingLevel ?? (prefs.thinking ? 'low' : 'off');
              return (
                <button key={v} className={cur === v ? 'on' : ''} onClick={() => update({ thinkingLevel: v, thinking: v !== 'off' })}>{l}</button>
              );
            })}
          </div>
        </div>
      </section>
    </div>
  );
}

// ---------------- Interface ----------------
function Interface({ prefs, update, onClearAll }: Props) {
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="tab-body">
      <section>
        <h3>Appearance</h3>
        <div className="seg">
          {(['system', 'light', 'dark'] as const).map((t) => (
            <button key={t} className={prefs.theme === t ? 'on' : ''} onClick={() => update({ theme: t })}>{t[0].toUpperCase() + t.slice(1)}</button>
          ))}
        </div>
      </section>
      <section>
        <h3>Input</h3>
        <Toggle on={prefs.sendOnEnter} onChange={(v) => update({ sendOnEnter: v })} label="Enter sends" hint="Otherwise use Ctrl+Enter. Shift+Enter always adds a new line." />
      </section>
      <section>
        <h3>Data</h3>
        <p className="muted small">Conversations (including audio) are stored by the bridge in SQLite at <code>data/parley.db</code>, so every browser pointed at this bridge sees the same chats. Endpoints live in <code>data/settings.json</code>.</p>
        {confirm ? (
          <div className="row-actions">
            <span className="small">Delete every conversation?</span>
            <button className="btn ghost sm" onClick={() => setConfirm(false)}>Cancel</button>
            <button className="btn danger sm" onClick={() => { onClearAll(); setConfirm(false); }}>Delete all</button>
          </div>
        ) : (
          <button className="btn danger sm" onClick={() => setConfirm(true)}><IconTrash size={14} /> Clear all conversations</button>
        )}
      </section>
    </div>
  );
}

export function Settings(props: Props) {
  const tabs: [SettingsTab, string][] = [['connections', 'Connections'], ['voice', 'Voice & TTS'], ['generation', 'Generation'], ['interface', 'Interface']];
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className="modal" role="dialog" aria-label="Settings">
        <nav className="modal-nav">
          <div className="modal-title">Settings</div>
          {tabs.map(([id, label]) => (
            <button key={id} className={props.tab === id ? 'on' : ''} onClick={() => props.setTab(id)}>{label}</button>
          ))}
        </nav>
        <div className="modal-content">
          <button className="icon-btn modal-close" onClick={props.onClose} aria-label="Close"><IconX /></button>
          {props.tab === 'connections' && <Connections {...props} />}
          {props.tab === 'voice' && <VoiceTab {...props} />}
          {props.tab === 'generation' && <Generation {...props} />}
          {props.tab === 'interface' && <Interface {...props} />}
        </div>
      </div>
    </div>
  );
}
