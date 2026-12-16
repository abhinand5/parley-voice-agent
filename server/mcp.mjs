// Zero-dependency stdio MCP client manager for Parley.
// Reads Pi's ~/.pi/agent/mcp.json (or a custom path from data/settings.json),
// lazily spawns stdio MCP servers (searxng, firecrawl, etc.), exposes their direct tools
// as compact OpenAI function definitions, and executes tools/call requests.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_MCP_CONFIG = path.join(os.homedir(), '.pi', 'agent', 'mcp.json');
const CALL_TIMEOUT_MS = 35_000;
const INIT_TIMEOUT_MS = 20_000;

// Compact schemas for well-known local web tools so we don't inject 3,300+ tokens
// of cloud-only Firecrawl/SearXNG options into every LLM prompt.
const COMPACT_SCHEMAS = {
  searxng_web_search: {
    description:
      'Search the web privately via local SearXNG. Use ONLY when you genuinely need up-to-date, live, local, or verifiable facts (news, weather, prices, releases, schedules, unfamiliar specifics). Returns titles, snippets, and URLs.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Concise search query' },
        time_range: { type: 'string', enum: ['day', 'month', 'year'], description: 'Optional recency filter for fresh/current info' },
        num_results: { type: 'integer', description: 'Number of results (default 5, max 8)' },
        categories: { type: 'string', description: 'Optional category: general, news, science, it' },
      },
      required: ['query'],
    },
  },
  firecrawl_scrape: {
    description:
      'Fetch and read the main content of a specific web page URL as clean markdown via local Firecrawl. Use when the user gives a URL or when a search snippet is not enough and you need the actual page text.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Full http(s) URL to read' },
        onlyMainContent: { type: 'boolean', description: 'Return only main article content (default true)' },
      },
      required: ['url'],
    },
  },
};

function expandHome(p) {
  if (!p) return DEFAULT_MCP_CONFIG;
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : path.resolve(p);
}

/** Extract clickable { title, url } sources and strip noisy fields from MCP tool output. */
function cleanToolOutput(toolName, rawText) {
  const sources = [];
  const seen = new Set();
  const addSource = (title, url) => {
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    let host = '';
    try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
    sources.push({ title: (title || host || url).trim().slice(0, 120), url, host });
  };

  let text = String(rawText ?? '').trim();

  if (toolName === 'firecrawl_scrape') {
    try {
      const parsed = JSON.parse(text);
      const md = parsed?.markdown ?? parsed?.data?.markdown;
      const meta = parsed?.metadata ?? parsed?.data?.metadata ?? {};
      if (meta.sourceURL || meta.url) addSource(meta.title, meta.sourceURL || meta.url);
      if (typeof md === 'string' && md.trim()) {
        const header = meta.title ? `# ${meta.title}\nSource: ${meta.sourceURL || meta.url || ''}\n\n` : '';
        text = header + md.trim();
      }
    } catch { /* plain markdown/text */ }
    if (text.length > 9000) text = text.slice(0, 9000) + '\n\n[...truncated]';
    return { text, sources };
  }

  if (toolName === 'searxng_web_search') {
    const blocks = text.split(/\n{2,}/);
    const cleaned = [];
    for (const block of blocks) {
      const title = block.match(/^Title:\s*(.+)$/m)?.[1]?.trim();
      const desc = block.match(/^Description:\s*(.+)$/m)?.[1]?.trim();
      const url = block.match(/^URL:\s*(\S+)$/m)?.[1]?.trim();
      if (url) addSource(title, url);
      if (title || desc || url) {
        cleaned.push([title && `Title: ${title}`, desc && `Snippet: ${desc}`, url && `URL: ${url}`].filter(Boolean).join('\n'));
      }
    }
    if (cleaned.length) text = cleaned.join('\n\n');
    if (text.length > 6000) text = text.slice(0, 6000) + '\n\n[...truncated]';
    return { text, sources };
  }

  // Generic MCP tool: extract any URLs opportunistically
  for (const m of text.matchAll(/https?:\/\/[^\s)>"']+/g)) addSource('', m[0]);
  if (text.length > 8000) text = text.slice(0, 8000) + '\n\n[...truncated]';
  return { text, sources: sources.slice(0, 8) };
}

class StdioMcpClient {
  constructor(name, spec) {
    this.name = name;
    this.spec = spec;
    this.proc = null;
    this.state = 'stopped'; // stopped | starting | ready | error
    this.error = '';
    this.tools = [];
    this.pending = new Map();
    this.nextId = 1;
    this.buf = '';
    this.startPromise = null;
  }

  async ensureStarted() {
    if (this.state === 'ready' && this.proc) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._start().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  async _start() {
    this.stop();
    this.state = 'starting';
    this.error = '';
    const child = spawn(this.spec.command, this.spec.args ?? [], {
      env: { ...process.env, ...(this.spec.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;
    this.buf = '';

    child.stdout.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let nl;
      while ((nl = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id != null && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      }
    });

    let stderrTail = '';
    child.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d.toString('utf8')).slice(-800);
    });

    child.on('exit', (code) => {
      if (this.proc === child) {
        this.proc = null;
        if (this.state !== 'stopped') {
          this.state = 'error';
          this.error = stderrTail.trim() || `MCP server exited (code ${code})`;
        }
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error(`MCP server "${this.name}" exited (code ${code})`));
        }
        this.pending.clear();
      }
    });

    child.on('error', (e) => {
      this.state = 'error';
      this.error = e.message;
    });

    try {
      await this._request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'parley', version: '0.1.0' },
      }, INIT_TIMEOUT_MS);
      this._notify('notifications/initialized');
      const list = await this._request('tools/list', {}, INIT_TIMEOUT_MS);
      this.tools = this._filterExposed(list?.tools ?? []);
      this.state = 'ready';
      this.error = '';
    } catch (e) {
      this.state = 'error';
      this.error = e.message || String(e);
      this.stop(true);
      throw e;
    }
  }

  _filterExposed(allTools) {
    const exp = this.spec.exposure ?? 'direct';
    const perTool = this.spec.toolExposure ?? {};
    return allTools.filter((t) => {
      if (perTool[t.name] !== undefined) return perTool[t.name] === 'direct';
      return exp !== 'hidden';
    });
  }

  _notify(method, params) {
    if (!this.proc?.stdin?.writable) return;
    const msg = params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method };
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  _request(method, params, timeoutMs = CALL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (!this.proc?.stdin?.writable) return reject(new Error(`MCP server "${this.name}" is not running`));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP "${this.name}" timed out on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async callTool(name, args) {
    await this.ensureStarted();
    const t0 = Date.now();
    // Apply sensible defaults for local tools
    const cleanArgs = { ...(args ?? {}) };
    if (name === 'searxng_web_search' && cleanArgs.num_results == null) cleanArgs.num_results = 5;
    if (name === 'firecrawl_scrape') {
      if (!cleanArgs.formats) cleanArgs.formats = ['markdown'];
      if (cleanArgs.onlyMainContent == null) cleanArgs.onlyMainContent = true;
    }
    const res = await this._request('tools/call', { name, arguments: cleanArgs }, CALL_TIMEOUT_MS);
    const durationMs = Date.now() - t0;
    const parts = Array.isArray(res?.content) ? res.content : [];
    const raw = parts
      .map((p) => (p?.type === 'text' ? p.text : typeof p === 'string' ? p : JSON.stringify(p)))
      .filter(Boolean)
      .join('\n\n');
    const isError = !!res?.isError;
    const { text, sources } = cleanToolOutput(name, raw);
    return { ok: !isError, content: text || '(no content returned)', sources, durationMs, error: isError ? text : null };
  }

  stop(keepError = false) {
    const prevError = this.error;
    const child = this.proc;
    this.proc = null;
    if (!keepError) {
      this.state = 'stopped';
      this.error = '';
    } else {
      this.error = prevError;
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`MCP server "${this.name}" stopped`));
    }
    this.pending.clear();
    if (child) {
      try { child.kill('SIGTERM'); } catch { /* gone */ }
    }
  }
}

export class McpManager {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.clients = new Map();
    this.loadedPath = '';
    this.configError = '';
  }

  configPath() {
    return expandHome(this.getConfig()?.configPath || DEFAULT_MCP_CONFIG);
  }

  enabled() {
    return this.getConfig()?.enabled !== false;
  }

  loadConfig() {
    const file = this.configPath();
    this.loadedPath = file;
    this.configError = '';
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      this.configError = fs.existsSync(file) ? `Invalid mcp.json: ${e.message}` : `MCP config not found at ${file}`;
      return {};
    }
    const servers = parsed?.mcpServers ?? {};
    // Remove clients that are no longer configured
    for (const [name, client] of this.clients.entries()) {
      if (!servers[name]) {
        client.stop();
        this.clients.delete(name);
      }
    }
    // Add or keep configured clients
    for (const [name, spec] of Object.entries(servers)) {
      if (!spec?.command) continue;
      if (!this.clients.has(name)) {
        this.clients.set(name, new StdioMcpClient(name, spec));
      }
    }
    return servers;
  }

  /** Build OpenAI-compatible `tools` definitions from configured direct tools (fast, uses Pi's mcp.json). */
  async listOpenAiTools() {
    if (!this.enabled()) return [];
    this.loadConfig();
    const out = [];
    for (const [serverName, client] of this.clients.entries()) {
      const perTool = client.spec.toolExposure ?? {};
      const directNames = Object.entries(perTool).filter(([, mode]) => mode === 'direct').map(([n]) => n);
      // Fast path: if all direct tools have compact schemas, we don't even need to cold-spawn MCP until first call!
      if (directNames.length > 0 && directNames.every((n) => COMPACT_SCHEMAS[n])) {
        for (const name of directNames) {
          out.push({
            type: 'function',
            function: {
              name,
              description: COMPACT_SCHEMAS[name].description,
              parameters: COMPACT_SCHEMAS[name].parameters,
            },
          });
        }
        continue;
      }
      // General path: query live tools/list from the MCP server
      try {
        await client.ensureStarted();
        for (const t of client.tools) {
          const compact = COMPACT_SCHEMAS[t.name];
          out.push({
            type: 'function',
            function: {
              name: t.name,
              description: compact?.description ?? t.description ?? `${serverName} tool ${t.name}`,
              parameters: compact?.parameters ?? t.inputSchema ?? { type: 'object', properties: {} },
            },
          });
        }
      } catch { /* server error captured on client.error */ }
    }
    return out;
  }

  /** Find which MCP server owns `toolName` and invoke it. */
  async callTool(toolName, args) {
    if (!this.enabled()) return { ok: false, content: 'Web search MCP is disabled in Settings.', sources: [], durationMs: 0, error: 'MCP disabled' };
    this.loadConfig();
    // 1. Check declared direct toolExposure first (lazy start!)
    for (const client of this.clients.values()) {
      const perTool = client.spec.toolExposure ?? {};
      if (perTool[toolName] === 'direct') {
        return client.callTool(toolName, args);
      }
    }
    // 2. Check already-discovered tools on live clients
    for (const client of this.clients.values()) {
      if (client.tools.some((t) => t.name === toolName)) {
        return client.callTool(toolName, args);
      }
    }
    // 3. Start any unstarted non-hidden clients and search
    for (const client of this.clients.values()) {
      if (client.state === 'stopped' && (client.spec.exposure ?? 'direct') !== 'hidden') {
        try {
          await client.ensureStarted();
          if (client.tools.some((t) => t.name === toolName)) {
            return client.callTool(toolName, args);
          }
        } catch { /* continue */ }
      }
    }
    return { ok: false, content: `Unknown MCP tool: ${toolName}`, sources: [], durationMs: 0, error: `Unknown tool: ${toolName}` };
  }

  async status() {
    this.loadConfig();
    const servers = [];
    for (const [name, client] of this.clients.entries()) {
      const perTool = client.spec.toolExposure ?? {};
      const declaredDirect = Object.entries(perTool).filter(([, m]) => m === 'direct').map(([n]) => n);
      const tools = client.tools.length ? client.tools.map((t) => t.name) : declaredDirect;
      servers.push({
        name,
        description: client.spec.description ?? '',
        state: client.state,
        error: client.error,
        tools,
      });
    }
    return {
      enabled: this.enabled(),
      configPath: this.loadedPath,
      configError: this.configError,
      servers,
    };
  }

  async reload() {
    this.stopAll();
    this.clients.clear();
    this.loadConfig();
    return this.status();
  }

  stopAll() {
    for (const client of this.clients.values()) client.stop();
  }
}
