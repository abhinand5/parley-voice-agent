// Parley bridge server — zero dependencies.
//  - serves the built UI from ../dist
//  - proxies any OpenAI-compatible LLM endpoint (/proxy/llm/<id>/...) so CORS never matters
//  - proxies the audio.cpp TTS server (/proxy/tts/...)
//  - manages the audio.cpp server process and its voice library (/api/tts/...)
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { AudioCppManager } from './audiocpp.mjs';
import { DuplexManager } from './duplex.mjs';
import { McpManager } from './mcp.mjs';
import { openDb } from './db.mjs';
import { openMemory } from './memory.mjs';
import { openToolkit } from './toolkit.mjs';

const execFileAsync = promisify(execFile);

/**
 * On Linux PipeWire/WirePlumber, Bluetooth headsets/speakers wait 2,000 ms after a mic closes
 * before switching from 8 kHz CVSD HFP back to 48 kHz AAC A2DP. Force the A2DP switch immediately
 * so TTS starts playing on clean Hi-Fi A2DP from syllable #1 instead of mid-sentence.
 */
async function switchBluetoothToA2dp() {
  if (process.platform !== 'linux') return { switched: false };
  // Give Chrome ~60 ms to release its PipeWire capture node first
  await new Promise((r) => setTimeout(r, 60));
  try {
    const { stdout } = await execFileAsync('pactl', ['list', 'cards'], { timeout: 2000 });
    const blocks = stdout.split(/\nCard #\d+\n/);
    let switched = false;
    for (const b of blocks) {
      const name = b.match(/^\s*Name:\s*(bluez_card\.\S+)/m)?.[1];
      if (!name) continue;
      const active = b.match(/^\s*Active Profile:\s*(\S+)/m)?.[1] ?? '';
      if (!active.startsWith('headset-head-unit') && active !== 'bap-duplex') continue;
      const avail = [...b.matchAll(/^\s*(a2dp-sink[^\s:]*):.*available:\s*yes/gm)].map((m) => m[1]);
      const target = ['a2dp-sink', 'a2dp-sink-sbc_xq', 'a2dp-sink-sbc'].find((p) => avail.includes(p)) ?? avail[0];
      if (!target) continue;
      await execFileAsync('pactl', ['set-card-profile', name, target], { timeout: 2000 });
      switched = true;
    }
    if (switched) await new Promise((r) => setTimeout(r, 320));
    return { switched };
  } catch {
    return { switched: false };
  }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const DATA = path.join(ROOT, 'data');
const SETTINGS_FILE = path.join(DATA, 'settings.json');
const PORT = Number(process.env.BRIDGE_PORT ?? 5180);
const HOST = process.env.BRIDGE_HOST ?? '127.0.0.1';

const IS_WIN = process.platform === 'win32';
const HAS_NVIDIA = !IS_WIN && fs.existsSync('/dev/nvidiactl');
const DEFAULT_SETTINGS = {
  endpoints: [
    { id: 'fish-thinker-exl3', name: 'Fish Realtime1-Mini Thinker (EXL3 64K)', baseUrl: 'http://127.0.0.1:8000', apiKey: '' },
  ],
  tts: {
    dir: process.env.AUDIOCPP_DIR || path.join(os.homedir(), 'audio.cpp'),
    exe: IS_WIN ? 'audiocpp_server.exe' : 'audiocpp_server',
    config: 'server.json',
    url: 'http://127.0.0.1:8081',
    autoStart: true,
  },
  mcp: {
    enabled: false,
    configPath: path.join(DATA, 'mcp.json'),
  },
  duplex: {
    url: 'http://127.0.0.1:8795',
    launchScript: path.join(ROOT, 'duplex', HAS_NVIDIA ? 'launch_nvidia.sh' : 'launch_r9700.sh'),
    containerName: HAS_NVIDIA ? 'fish-duplex-cuda' : 'fish-duplex-r9700',
    autoStart: false,
  },
};

// ---------- settings ----------
let settings = structuredClone(DEFAULT_SETTINGS);
async function loadSettings() {
  try {
    const raw = JSON.parse(await fsp.readFile(SETTINGS_FILE, 'utf8'));
    settings = {
      ...DEFAULT_SETTINGS,
      ...raw,
      tts: { ...DEFAULT_SETTINGS.tts, ...(raw.tts ?? {}) },
      mcp: { ...DEFAULT_SETTINGS.mcp, ...(raw.mcp ?? {}) },
      duplex: { ...DEFAULT_SETTINGS.duplex, ...(raw.duplex ?? {}) },
    };
  } catch {
    await saveSettings();
  }
}
async function saveSettings() {
  await fsp.mkdir(DATA, { recursive: true });
  await fsp.writeFile(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}

const tts = new AudioCppManager(() => settings.tts, DATA);
const duplex = new DuplexManager(() => settings.duplex);
const mcp = new McpManager(() => settings.mcp);
const db = openDb(DATA);
const memory = openMemory(db.raw);
const toolkit = openToolkit(DATA);

// ---------- helpers ----------
function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const payload = isBuf || typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': isBuf ? 'application/octet-stream' : typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json',
    ...headers,
  });
  res.end(payload);
}

async function readBody(req, limit = 256 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
async function readJson(req) {
  const buf = await readBody(req);
  return buf.length ? JSON.parse(buf.toString('utf8')) : {};
}

export function normalizeBaseUrl(u) {
  let s = String(u ?? '').trim();
  if (!s) return s;
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  s = s.replace(/\/+$/, '');
  s = s.replace(/\/v1$/i, '');
  return s;
}

const HOP_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade', 'expect', 'origin', 'referer', 'accept-encoding']);

async function forward(req, res, targetUrl, extraHeaders = {}) {
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP_HEADERS.has(k) && !k.startsWith('sec-')) headers[k] = v;
  Object.assign(headers, extraHeaders);
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
  let upstream;
  try {
    upstream = await fetch(targetUrl, { method: req.method, headers, body, signal: ac.signal });
  } catch (e) {
    if (ac.signal.aborted) return;
    return send(res, 502, { error: { message: `Cannot reach ${targetUrl}: ${e.cause?.message ?? e.message}` } });
  }
  const outHeaders = {};
  upstream.headers.forEach((v, k) => { if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) outHeaders[k] = v; });
  outHeaders['cache-control'] = 'no-cache';
  res.writeHead(upstream.status, outHeaders);
  res.flushHeaders?.();
  if (!upstream.body) return res.end();
  Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
}

async function fetchJson(url, apiKey, timeoutMs = 3000) {
  const r = await fetch(url, {
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// Probe an endpoint: models, server flavour, modalities.
async function probe(baseUrl, apiKey, timeoutMs = 3000) {
  const base = normalizeBaseUrl(baseUrl);
  const out = { baseUrl: base, ok: false, kind: 'openai', models: [], modalities: null, ctx: null, error: null };
  try {
    const m = await fetchJson(`${base}/v1/models`, apiKey, timeoutMs);
    out.models = (m.data ?? []).map((x) => x.id).filter(Boolean);
    const owner = m.data?.[0]?.owned_by;
    if (owner === 'llamacpp') out.kind = 'llama.cpp';
    else if (owner === 'vllm') out.kind = 'vLLM';
    out.ctx = m.data?.[0]?.meta?.n_ctx ?? m.data?.[0]?.max_model_len ?? null;
    out.ok = true;
  } catch (e) {
    out.error = e.cause?.message ?? e.message;
    return out;
  }
  // llama.cpp: /props exposes modalities
  try {
    const p = await fetchJson(`${base}/props`, apiKey, timeoutMs);
    if (p.modalities) { out.modalities = p.modalities; out.kind = 'llama.cpp'; }
    if (p.default_generation_settings?.n_ctx) out.ctx = p.default_generation_settings.n_ctx;
  } catch { /* not llama.cpp */ }
  // Ollama: /api/version
  if (out.kind === 'openai') {
    try { await fetchJson(`${base}/api/version`, apiKey, 1000); out.kind = 'ollama'; } catch { /* not ollama */ }
  }
  return out;
}

const SCAN_PORTS = [
  [8005, 'vLLM'], [8006, 'vLLM'], [8007, 'llama.cpp'], [8008, 'vLLM'],
  [8080, 'llama.cpp'], [8081, 'llama.cpp'], [8082, 'llama.cpp'], [11434, 'Ollama'], [1234, 'LM Studio'],
  [8000, 'vLLM'], [5000, 'TabbyAPI'], [5001, 'KoboldCpp'], [3000, 'server'], [4000, 'LiteLLM'], [1337, 'Jan'],
  [30000, 'SGLang'], [8888, 'server'], [9090, 'server'],
];

// ---------- routes ----------
async function handleApi(req, res, url) {
  const p = url.pathname;

  if (p === '/api/settings' && req.method === 'GET') return send(res, 200, settings);
  if (p === '/api/settings' && req.method === 'PUT') {
    const body = await readJson(req);
    if (Array.isArray(body.endpoints)) {
      settings.endpoints = body.endpoints.map((e) => ({
        id: String(e.id || Math.random().toString(36).slice(2, 10)),
        name: String(e.name || e.baseUrl),
        baseUrl: normalizeBaseUrl(e.baseUrl),
        apiKey: String(e.apiKey ?? ''),
      }));
    }
    if (body.tts && typeof body.tts === 'object') settings.tts = { ...settings.tts, ...body.tts };
    if (body.mcp && typeof body.mcp === 'object') settings.mcp = { ...settings.mcp, ...body.mcp };
    if (body.duplex && typeof body.duplex === 'object') settings.duplex = { ...settings.duplex, ...body.duplex };
    await saveSettings();
    return send(res, 200, settings);
  }

  // ----- conversations (SQLite) -----
  if (p === '/api/conversations' && req.method === 'GET') return send(res, 200, { conversations: db.list() });
  if (p === '/api/conversations' && req.method === 'DELETE') { db.clear(); return send(res, 200, { ok: true }); }
  if (p === '/api/conversations/import' && req.method === 'POST') {
    const { conversations } = await readJson(req);
    return send(res, 200, { imported: db.importMany(Array.isArray(conversations) ? conversations : []) });
  }
  const cm = p.match(/^\/api\/conversations\/([^/]+)$/);
  if (cm) {
    const id = decodeURIComponent(cm[1]);
    if (req.method === 'GET') {
      const c = db.get(id);
      return c ? send(res, 200, c) : send(res, 404, { error: { message: 'Conversation not found' } });
    }
    if (req.method === 'PUT') {
      const c = await readJson(req);
      db.put({ ...c, id });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'DELETE') { db.remove(id); return send(res, 200, { ok: true }); }
  }

  if (p === '/api/probe' && req.method === 'POST') {
    const { baseUrl, apiKey } = await readJson(req);
    return send(res, 200, await probe(baseUrl, apiKey, 5000));
  }

  if (p === '/api/scan' && req.method === 'POST') {
    // TTS port is excluded — it serves /v1/models too but isn't an LLM.
    const ttsPort = Number(new URL(settings.tts.url).port);
    const results = await Promise.all(
      SCAN_PORTS.filter(([port]) => port !== ttsPort).map(async ([port, label]) => {
        const r = await probe(`http://127.0.0.1:${port}`, '', 1200);
        return r.ok ? { ...r, port, label: r.kind === 'openai' ? label : r.kind } : null;
      }),
    );
    return send(res, 200, { found: results.filter(Boolean) });
  }

  if (p === '/api/endpoints/status' && req.method === 'GET') {
    const statuses = await Promise.all(settings.endpoints.map(async (e) => ({ id: e.id, ...(await probe(e.baseUrl, e.apiKey, 2500)) })));
    return send(res, 200, { endpoints: statuses });
  }

  // ----- Audio helpers (Bluetooth A2DP fast-switch on Linux PipeWire) -----
  if (p === '/api/audio/bt-a2dp' && req.method === 'POST') return send(res, 200, await switchBluetoothToA2dp());

  // ----- MCP tools (SearXNG / Firecrawl from ~/.pi/agent/mcp.json) -----
  if (p === '/api/mcp/status' && req.method === 'GET') return send(res, 200, await mcp.status());
  if (p === '/api/mcp/tools' && req.method === 'GET') return send(res, 200, { tools: await mcp.listOpenAiTools() });
  if (p === '/api/mcp/reload' && req.method === 'POST') return send(res, 200, await mcp.reload());
  if (p === '/api/mcp/call' && req.method === 'POST') {
    const { name, arguments: args } = await readJson(req);
    if (!name) return send(res, 400, { error: 'Tool name is required' });
    try {
      const result = await mcp.callTool(String(name), args && typeof args === 'object' ? args : {});
      return send(res, 200, result);
    } catch (e) {
      return send(res, 200, { ok: false, content: `Tool error: ${e.message}`, sources: [], durationMs: 0, error: e.message });
    }
  }

  // ----- Built-in Agent Toolkit (weather, run_python, clock, workspace artifacts) -----
  if (p === '/api/toolkit/tools' && req.method === 'GET') return send(res, 200, { tools: toolkit.tools });
  if (p === '/api/toolkit/call' && req.method === 'POST') {
    const { name, arguments: args } = await readJson(req);
    try {
      const out = await toolkit.execute(String(name || ''), args && typeof args === 'object' ? args : {});
      return send(res, 200, out);
    } catch (e) {
      return send(res, 200, { ok: false, content: `Toolkit error: ${e.message}`, sources: [], durationMs: 0, error: e.message });
    }
  }
  const wm = p.match(/^\/api\/workspace\/([^/]+)$/);
  if (wm && req.method === 'GET') {
    const file = toolkit.resolveWorkspaceFile(decodeURIComponent(wm[1]));
    if (!file) return send(res, 404, { error: 'Workspace file not found' });
    const ext = path.extname(file).toLowerCase();
    const mimeMap = {
      '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
      '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
      '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
      '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.py': 'text/plain; charset=utf-8',
      '.pdf': 'application/pdf',
    };
    return send(res, 200, await fsp.readFile(file), { 'content-type': mimeMap[ext] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
  }

  // ----- Custom Personas & Hermes-style Persistent Memory -----
  if (p === '/api/personas' && req.method === 'GET') return send(res, 200, { personas: memory.listPersonas() });
  if (p === '/api/personas' && req.method === 'POST') {
    const body = await readJson(req);
    return send(res, 200, { persona: memory.savePersona(body), personas: memory.listPersonas() });
  }
  const pm = p.match(/^\/api\/personas\/([^/]+)$/);
  if (pm && req.method === 'DELETE') {
    const id = decodeURIComponent(pm[1]);
    const wipe = url.searchParams.get('wipeMemory') === '1';
    memory.deletePersona(id, wipe);
    return send(res, 200, { ok: true, personas: memory.listPersonas() });
  }

  if (p === '/api/memory/tools' && req.method === 'GET') return send(res, 200, { tools: memory.tools });
  if (p === '/api/memory' && req.method === 'GET') {
    const personaId = url.searchParams.get('personaId') || 'assistant';
    const personaName = url.searchParams.get('personaName') || '';
    return send(res, 200, memory.getMemoryBundle(personaId, personaName));
  }
  if (p === '/api/memory' && req.method === 'POST') {
    const body = await readJson(req);
    return send(res, 200, memory.addMemory(body));
  }
  if (p === '/api/memory/tool' && req.method === 'POST') {
    const { personaId, name, arguments: args } = await readJson(req);
    return send(res, 200, memory.executeTool(personaId, String(name || ''), args && typeof args === 'object' ? args : {}));
  }
  if (p === '/api/memory/consolidate' && req.method === 'POST') {
    const { personaId, personaName, messages, endpointId, model } = await readJson(req);
    let llmUrl = '';
    let apiKey = '';
    let llmModel = String(model || '');
    // Prefer local Thinker (:8000) when Full-Duplex stack is live; else use active LLM endpoint
    try {
      const h = await fetch('http://127.0.0.1:8000/health', { signal: AbortSignal.timeout(1000) });
      if (h.ok) {
        llmUrl = 'http://127.0.0.1:8000';
        llmModel = 'fishaudio/realtime1-mini-thinker';
      }
    } catch { /* thinker not running */ }
    if (!llmUrl && endpointId) {
      const ep = settings.endpoints.find((e) => e.id === endpointId);
      if (ep) { llmUrl = normalizeBaseUrl(ep.baseUrl); apiKey = ep.apiKey || ''; }
    }
    if (!llmUrl || !llmModel) return send(res, 200, { ok: false, skipped: 'no LLM available' });
    try {
      const out = await memory.consolidate({ personaId, personaName, messages, llmUrl, apiKey, model: llmModel });
      return send(res, 200, out);
    } catch (e) {
      return send(res, 200, { ok: false, error: e.message });
    }
  }
  const mm = p.match(/^\/api\/memory\/([^/]+)$/);
  if (mm) {
    const id = decodeURIComponent(mm[1]);
    if (req.method === 'PUT') return send(res, 200, { item: memory.updateMemory(id, await readJson(req)) });
    if (req.method === 'DELETE') return send(res, 200, memory.deleteMemory(id));
  }

  // ----- Full-Duplex (Fish Realtime1-Mini) -----
  if (p === '/api/duplex/status' && req.method === 'GET') return send(res, 200, await duplex.status());
  if (p === '/api/duplex/start' && req.method === 'POST') return send(res, 200, await duplex.start());
  if (p === '/api/duplex/stop' && req.method === 'POST') return send(res, 200, await duplex.stop());
  if (p === '/api/duplex/logs' && req.method === 'GET') return send(res, 200, { lines: duplex.logs });

  // ----- TTS / audio.cpp -----
  if (p === '/api/tts/status' && req.method === 'GET') return send(res, 200, await tts.status());
  if (p === '/api/tts/start' && req.method === 'POST') return send(res, 200, await tts.start());
  if (p === '/api/tts/stop' && req.method === 'POST') return send(res, 200, await tts.stop());
  if (p === '/api/tts/restart' && req.method === 'POST') { await tts.stop(); return send(res, 200, await tts.start()); }
  if (p === '/api/tts/logs' && req.method === 'GET') return send(res, 200, { lines: tts.logs });
  if (p === '/api/tts/voices' && req.method === 'GET') return send(res, 200, { voices: await tts.listVoices() });
  if (p === '/api/tts/voices' && req.method === 'POST') {
    const { name, wavBase64, transcript } = await readJson(req);
    return send(res, 200, await tts.saveVoice(name, wavBase64, transcript));
  }
  const vm = p.match(/^\/api\/tts\/voices\/([^/]+)$/);
  if (vm && req.method === 'DELETE') return send(res, 200, await tts.deleteVoice(decodeURIComponent(vm[1])));
  if (vm && req.method === 'GET') {
    const file = await tts.voiceFile(decodeURIComponent(vm[1]));
    if (!file) return send(res, 404, { error: 'not found' });
    return send(res, 200, await fsp.readFile(file), { 'content-type': 'audio/wav' });
  }

  return send(res, 404, { error: 'Unknown API route' });
}

async function handleProxy(req, res, url) {
  const llm = url.pathname.match(/^\/proxy\/llm\/([^/]+)(\/.*)$/);
  if (llm) {
    const ep = settings.endpoints.find((e) => e.id === decodeURIComponent(llm[1]));
    if (!ep) return send(res, 404, { error: { message: 'Unknown endpoint' } });
    const extra = ep.apiKey ? { authorization: `Bearer ${ep.apiKey}` } : {};
    return forward(req, res, normalizeBaseUrl(ep.baseUrl) + llm[2] + url.search, extra);
  }
  const t = url.pathname.match(/^\/proxy\/tts(\/.*)$/);
  if (t) {
    if (req.method === 'POST' && t[1] === '/v1/audio/speech') {
      const body = await readBody(req);
      try {
        const j = JSON.parse(body.toString('utf8'));
        tts.log(`[speech] model=${j.model} voice=${j.voice ?? '(default)'} lang=${j.language ?? 'auto'} chars=${String(j.input ?? '').length}`);
      } catch { /* non-json */ }
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableFinished) ac.abort(); });
      const targetUrl = settings.tts.url.replace(/\/+$/, '') + t[1] + url.search;
      let upstream;
      try {
        upstream = await fetch(targetUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: ac.signal });
      } catch (e) {
        if (ac.signal.aborted) return;
        return send(res, 502, { error: { message: `Cannot reach ${targetUrl}: ${e.cause?.message ?? e.message}` } });
      }
      const outHeaders = {};
      upstream.headers.forEach((v, k) => { if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) outHeaders[k] = v; });
      outHeaders['cache-control'] = 'no-cache';
      res.writeHead(upstream.status, outHeaders);
      res.flushHeaders?.();
      if (!upstream.body) return res.end();
      return Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
    }
    return forward(req, res, settings.tts.url.replace(/\/+$/, '') + t[1] + url.search);
  }
  return send(res, 404, { error: 'Unknown proxy route' });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2' };
async function serveStatic(req, res, url) {
  let file = path.normalize(path.join(DIST, decodeURIComponent(url.pathname)));
  if (!file.startsWith(DIST)) return send(res, 403, 'Forbidden');
  try {
    const st = await fsp.stat(file);
    if (st.isDirectory()) file = path.join(file, 'index.html');
  } catch {
    file = path.join(DIST, 'index.html');
  }
  if (!fs.existsSync(file)) return send(res, 200, 'UI not built yet. Run `npm run build`, or use `npm run dev` and open http://localhost:5173');
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/proxy/')) return await handleProxy(req, res, url);
    return await serveStatic(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, e.status ?? 500, { error: { message: e.message } });
    else res.destroy();
  }
});
server.requestTimeout = 0;
server.headersTimeout = 60_000;

// Zero-dependency WebSocket upgrade tunnel for Full-Duplex Realtime API (/proxy/realtime -> ws://.../v1/realtime)
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/proxy/realtime') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  let target;
  try {
    target = new URL(settings.duplex.url || 'http://127.0.0.1:8795');
  } catch {
    socket.write('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const host = target.hostname;
  const port = Number(target.port || (target.protocol === 'https:' || target.protocol === 'wss:' ? 443 : 80));
  const upstreamPath = `/v1/realtime${url.search}`;
  const upstream = net.connect(port, host);
  socket.setNoDelay(true);
  upstream.setNoDelay(true);

  const fail = () => {
    if (!socket.destroyed) {
      try { socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); } catch { /* ignore */ }
      socket.destroy();
    }
    if (!upstream.destroyed) upstream.destroy();
  };

  upstream.once('connect', () => {
    const hdrLines = [`GET ${upstreamPath} HTTP/1.1`, `Host: ${host}:${port}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      const v = req.rawHeaders[i + 1];
      if (/^(host|origin|referer)$/i.test(k)) continue;
      hdrLines.push(`${k}: ${v}`);
    }
    hdrLines.push('', '');
    upstream.write(hdrLines.join('\r\n'));
    if (head?.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });

  upstream.on('error', fail);
  socket.on('error', () => { if (!upstream.destroyed) upstream.destroy(); });
  socket.on('close', () => { if (!upstream.destroyed) upstream.destroy(); });
  upstream.on('close', () => { if (!socket.destroyed) socket.destroy(); });
});

await loadSettings();
tts.cleanupOrphan(); // an audio.cpp orphaned by a previous run that died without cleanup
server.listen(PORT, HOST, async () => {
  console.log(`\n  Parley bridge  →  http://${HOST}:${PORT}\n`);
  if (settings.tts.autoStart) {
    const s = await tts.start();
    console.log(`  audio.cpp TTS  →  ${settings.tts.url}  (${s.state}${s.message ? ': ' + s.message : ''})\n`);
  }
  const ds = await duplex.status();
  console.log(`  Full-Duplex    →  ${settings.duplex.url}  (${ds.state})\n`);
});

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, async () => { mcp.stopAll(); await duplex.stop({ onlyManaged: true }); await tts.stop({ onlyManaged: true }); db.close(); process.exit(0); });
}
process.on('exit', () => { mcp.stopAll(); duplex.killSync(); tts.killSync(); });
