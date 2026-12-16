// Manages the local Fish Realtime1-Mini Full-Duplex stack (ATD + Thinker EXL3 + fish_duplex + audio.cpp).
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_LOG = 400;

export class DuplexManager {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.proc = null;
    this.logs = [];
    this.state = 'stopped';
    this.message = '';
    this.startPromise = null;
    this.watchTimer = null;
  }

  get cfg() {
    const c = this.getConfig();
    return {
      url: String(c.url || 'http://127.0.0.1:8795').replace(/\/+$/, ''),
      launchScript: c.launchScript ? path.resolve(c.launchScript) : '',
      containerName: String(c.containerName || 'fish-duplex-r9700'),
      autoStart: !!c.autoStart,
    };
  }

  log(line) {
    for (const l of String(line).split(/\r?\n/)) {
      if (!l.trim()) continue;
      this.logs.push(l);
      if (this.logs.length > MAX_LOG) this.logs.shift();
    }
  }

  async healthInfo(timeoutMs = 1500) {
    try {
      const r = await fetch(`${this.cfg.url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) return null;
      return await r.json().catch(() => ({ ok: true }));
    } catch {
      return null;
    }
  }

  async status() {
    const { url, launchScript, containerName } = this.cfg;
    const h = await this.healthInfo();
    const up = !!h?.ok;
    let state = this.state;
    if (up) {
      state = this.proc ? 'running' : 'external';
      if (this.state === 'starting') {
        this.state = state;
        this.message = '';
      }
    } else if (this.proc && this.state === 'starting') {
      state = 'starting';
    } else if (this.proc) {
      state = 'error';
    } else if (this.state !== 'starting') {
      state = this.state === 'error' ? 'error' : 'stopped';
    }
    return {
      state,
      message: this.message,
      managed: !!this.proc,
      pid: this.proc?.pid ?? null,
      url,
      containerName,
      scriptFound: !!launchScript && fs.existsSync(launchScript),
      sessions: typeof h?.sessions === 'number' ? h.sessions : 0,
      capacity: typeof h?.capacity === 'number' ? h.capacity : 0,
    };
  }

  async start() {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._start().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  async _start() {
    const existing = await this.healthInfo();
    if (existing?.ok) {
      this.state = this.proc ? 'running' : 'external';
      this.message = this.proc ? '' : 'Already running (started outside Parley)';
      return this.status();
    }
    const { launchScript } = this.cfg;
    if (!launchScript || !fs.existsSync(launchScript)) {
      this.state = 'error';
      this.message = `Launch script not found at ${launchScript || '(unset)'}`;
      return this.status();
    }
    if (this.proc) {
      return this.status();
    }

    this.state = 'starting';
    this.message = 'Loading ATD + Thinker EXL3 + S2-Pro (~45s)…';
    this.log(`$ bash ${launchScript}`);
    const child = spawn('bash', [launchScript], {
      cwd: path.dirname(launchScript),
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = child;
    child.stdout.on('data', (d) => this.log(d.toString()));
    child.stderr.on('data', (d) => this.log(d.toString()));
    child.on('exit', (code) => {
      this.log(`[duplex launcher exited with code ${code}]`);
      this.clearWatch();
      if (this.proc === child) {
        this.proc = null;
        if (this.state !== 'stopped') {
          this.state = 'error';
          const lastErr = [...this.logs].reverse().find((l) => /error|warning|failed|vram/i.test(l));
          this.message = lastErr || `Full-Duplex launcher exited (code ${code}). Check the logs.`;
        }
      }
    });
    child.on('error', (e) => {
      this.log(`[spawn error] ${e.message}`);
      this.clearWatch();
      this.state = 'error';
      this.message = e.message;
    });

    // Wait briefly (~2.5s) to catch immediate pre-flight failures (e.g. VRAM held by another container)
    const quickDeadline = Date.now() + 2500;
    while (Date.now() < quickDeadline) {
      if (!this.proc) break;
      if ((await this.healthInfo(600))?.ok) {
        this.state = 'running';
        this.message = '';
        return this.status();
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    // Continue watching in background until healthy or timed out (180s)
    if (this.proc && this.state === 'starting') {
      const deadline = Date.now() + 180_000;
      this.clearWatch();
      this.watchTimer = setInterval(async () => {
        if (!this.proc) {
          this.clearWatch();
          return;
        }
        if ((await this.healthInfo(800))?.ok) {
          this.state = 'running';
          this.message = '';
          this.clearWatch();
        } else if (Date.now() > deadline) {
          this.state = 'error';
          this.message = 'Timed out waiting for Full-Duplex server to become healthy. Check the logs.';
          this.clearWatch();
        }
      }, 1500);
    }

    return this.status();
  }

  clearWatch() {
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
  }

  async stop({ onlyManaged = false } = {}) {
    this.clearWatch();
    const { containerName } = this.cfg;
    if (this.proc) {
      this.state = 'stopped';
      this.message = '';
      const child = this.proc;
      this.proc = null;
      try { child.kill('SIGTERM'); } catch { /* gone */ }
      if (containerName) {
        await new Promise((resolve) => {
          execFile('docker', ['rm', '-f', containerName], { timeout: 10_000 }, () => resolve());
        });
      }
      await new Promise((r) => { child.once('exit', r); setTimeout(r, 3000); });
    } else if (!onlyManaged && (await this.healthInfo())?.ok) {
      if (containerName) {
        this.state = 'stopped';
        this.message = '';
        this.log(`$ docker rm -f ${containerName}`);
        await new Promise((resolve) => {
          execFile('docker', ['rm', '-f', containerName], { timeout: 10_000 }, () => resolve());
        });
      } else {
        this.message = 'Full-Duplex server was started outside Parley — stop it where it was launched.';
      }
    } else {
      this.state = 'stopped';
      this.message = '';
    }
    return this.status();
  }

  killSync() {
    this.clearWatch();
    if (!this.proc?.pid) return;
    try { process.kill(this.proc.pid, 'SIGTERM'); } catch { /* already gone */ }
  }
}
