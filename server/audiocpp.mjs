// Manages an audio.cpp `audiocpp_server` process and its voice library.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VOICE_NAME = /^[A-Za-z0-9_-]{1,48}$/;
const MAX_LOG = 400;
const WATCHDOG = path.join(path.dirname(fileURLToPath(import.meta.url)), 'watchdog.mjs');

export class AudioCppManager {
  /** @param dataDir where the PID of the audio.cpp we launched is recorded */
  constructor(getConfig, dataDir) {
    this.getConfig = getConfig;
    this.pidFile = path.join(dataDir, 'audiocpp.pid');
    this.proc = null;
    this.logs = [];
    this.state = 'stopped';
    this.message = '';
    this.startPromise = null;
  }

  /**
   * Kill an audio.cpp left over from a previous bridge run (e.g. the watchdog didn't get to it).
   * Only the PID we recorded is touched, and only if it's still an audiocpp_server process,
   * so a server you started yourself is never killed.
   */
  cleanupOrphan() {
    let owner, pid;
    try { [owner, pid] = fs.readFileSync(this.pidFile, 'utf8').trim().split(':').map(Number); } catch { return; }
    // another bridge (sharing this data folder) still owns it → leave it alone
    try { process.kill(owner, 0); return; } catch (e) { if (e.code === 'EPERM') return; }
    try {
      if (process.platform === 'win32') {
        const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
        if (out.toLowerCase().includes('audiocpp_server')) {
          execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          this.log(`[killed leftover audio.cpp from a previous run, pid ${pid}]`);
        }
      } else {
        const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').toLowerCase();
        if (cmd.includes('audiocpp_server')) {
          process.kill(pid, 'SIGTERM');
          this.log(`[killed leftover audio.cpp from a previous run, pid ${pid}]`);
        }
      }
    } catch { /* not running */ }
    try { fs.unlinkSync(this.pidFile); } catch { /* gone */ }
  }

  get paths() {
    const c = this.getConfig();
    const dir = path.resolve(c.dir);
    return { dir, exe: path.resolve(dir, c.exe), config: path.resolve(dir, c.config), url: c.url.replace(/\/+$/, '') };
  }

  readServerConfig() {
    try {
      return JSON.parse(fs.readFileSync(this.paths.config, 'utf8'));
    } catch {
      return null;
    }
  }

  voiceDir() {
    const cfg = this.readServerConfig();
    const { dir, config } = this.paths;
    const vd = cfg?.voice_dir ?? 'voices';
    return path.resolve(path.dirname(config ?? dir), vd);
  }

  log(line) {
    for (const l of String(line).split(/\r?\n/)) {
      if (!l.trim()) continue;
      this.logs.push(l);
      if (this.logs.length > MAX_LOG) this.logs.shift();
    }
  }

  async healthy(timeoutMs = 1500) {
    try {
      const r = await fetch(`${this.paths.url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
      return r.ok;
    } catch {
      return false;
    }
  }

  readModelSpec(family) {
    if (!family) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(this.paths.dir, 'model_specs', `${family}.json`), 'utf8'));
    } catch {
      return null;
    }
  }

  async status() {
    const cfg = this.readServerConfig();
    const { exe, config, url } = this.paths;
    const up = await this.healthy();
    let state = this.state;
    if (up) state = this.proc ? 'running' : 'external';
    else if (this.proc && this.state !== 'starting') state = 'error';
    else if (!this.proc && this.state !== 'starting') state = this.state === 'error' ? 'error' : 'stopped';
    const models = (cfg?.models ?? []).map((m) => {
      const spec = this.readModelSpec(m.family);
      const builtinVoices = Array.isArray(spec?.ui?.builtin_voices) ? spec.ui.builtin_voices : [];
      const defaultVoice = spec?.ui?.default_voice ?? builtinVoices[0] ?? null;
      return {
        id: m.id,
        family: m.family,
        task: m.task,
        installed: fs.existsSync(path.resolve(path.dirname(config), m.path)),
        // chatterbox_turbo / kokoro / pocket-tts (tts) don't use voice_dir clones; cloning-task models & omnivoice do
        cloning: ['clon', 'clone'].includes(m.task) || m.family === 'omnivoice',
        streaming: m.mode === 'streaming',
        sampleRate: m.family === 'fish_audio' || m.family === 'zonos3' ? 44100 : 24000,
        ...(builtinVoices.length ? { builtinVoices, defaultVoice } : {}),
      };
    });
    return {
      state,
      message: this.message,
      managed: !!this.proc,
      pid: this.proc?.pid ?? null,
      url,
      exeFound: fs.existsSync(exe),
      configFound: fs.existsSync(config),
      backend: cfg?.backend ?? null,
      models,
      voiceDir: this.voiceDir(),
    };
  }

  async start() {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._start().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  async _start() {
    if (await this.healthy()) {
      this.state = this.proc ? 'running' : 'external';
      this.message = this.proc ? '' : 'Already running (started outside Parley)';
      return this.status();
    }
    const { dir, exe, config } = this.paths;
    if (!fs.existsSync(exe)) {
      this.state = 'error';
      this.message = `audiocpp_server not found at ${exe}`;
      return this.status();
    }
    if (!fs.existsSync(config)) {
      this.state = 'error';
      this.message = `server config not found at ${config}`;
      return this.status();
    }
    await fsp.mkdir(this.voiceDir(), { recursive: true });
    this.state = 'starting';
    this.message = '';
    this.log(`$ ${exe} --config ${config}`);
    const env = { ...process.env };
    const espeakDir = path.join(dir, 'espeak-ng', 'espeakng_loader');
    if (fs.existsSync(espeakDir)) {
      env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${espeakDir}:${env.LD_LIBRARY_PATH}` : espeakDir;
      const espeakData = path.join(espeakDir, 'espeak-ng-data');
      if (fs.existsSync(espeakData) && !env.ESPEAK_DATA_PATH) env.ESPEAK_DATA_PATH = espeakData;
    }
    const child = spawn(exe, ['--config', config], { cwd: dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = child;
    if (child.pid) {
      try { fs.mkdirSync(path.dirname(this.pidFile), { recursive: true }); fs.writeFileSync(this.pidFile, `${process.pid}:${child.pid}`); } catch { /* best effort */ }
      // detached watchdog: if this bridge dies without cleaning up (window closed, crash, kill), audio.cpp dies too
      spawn(process.execPath, [WATCHDOG, String(process.pid), String(child.pid)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
    child.stdout.on('data', (d) => this.log(d.toString()));
    child.stderr.on('data', (d) => this.log(d.toString()));
    child.on('exit', (code) => {
      this.log(`[process exited with code ${code}]`);
      try { fs.unlinkSync(this.pidFile); } catch { /* gone */ }
      if (this.proc === child) {
        this.proc = null;
        if (this.state !== 'stopped') {
          this.state = 'error';
          this.message = `audio.cpp server exited (code ${code}). Check the logs.`;
        }
      }
    });
    child.on('error', (e) => {
      this.log(`[spawn error] ${e.message}`);
      this.state = 'error';
      this.message = e.message;
    });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (!this.proc) break;
      if (await this.healthy(800)) {
        this.state = 'running';
        this.message = '';
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    if (this.state === 'starting') {
      this.state = 'error';
      this.message = 'Timed out waiting for audio.cpp to become healthy';
    }
    return this.status();
  }

  async stop({ onlyManaged = false } = {}) {
    if (this.proc) {
      this.state = 'stopped';
      this.message = '';
      const child = this.proc;
      this.proc = null;
      child.kill();
      await new Promise((r) => { child.once('exit', r); setTimeout(r, 3000); });
    } else if (!onlyManaged && (await this.healthy())) {
      this.message = 'Server was started outside Parley — stop it where it was launched.';
    }
    return this.status();
  }

  killSync() {
    if (!this.proc?.pid) return;
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        process.kill(this.proc.pid, 'SIGTERM');
      }
    } catch { /* already gone */ }
  }

  async listVoices() {
    const vd = this.voiceDir();
    let files = [];
    try { files = await fsp.readdir(vd); } catch { return []; }
    return files.filter((f) => f.toLowerCase().endsWith('.wav')).map((f) => f.slice(0, -4)).sort();
  }

  async voiceFile(name) {
    if (!VOICE_NAME.test(name)) return null;
    const f = path.join(this.voiceDir(), `${name}.wav`);
    return fs.existsSync(f) ? f : null;
  }

  async saveVoice(name, wavBase64, transcript) {
    if (!VOICE_NAME.test(name ?? '')) throw Object.assign(new Error('Voice name must be 1-48 chars: letters, digits, - or _'), { status: 400 });
    const buf = Buffer.from(String(wavBase64 ?? '').replace(/^data:[^,]+,/, ''), 'base64');
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') throw Object.assign(new Error('Expected WAV data'), { status: 400 });
    const vd = this.voiceDir();
    await fsp.mkdir(vd, { recursive: true });
    await fsp.writeFile(path.join(vd, `${name}.wav`), buf);
    await this.writeTranscript(name, transcript);
    return { ok: true, voices: await this.listVoices() };
  }

  async deleteVoice(name) {
    const f = await this.voiceFile(name);
    if (f) await fsp.unlink(f);
    await this.writeTranscript(name, null);
    return { ok: true, voices: await this.listVoices() };
  }

  // voice_dir/prompt_text holds `<name>|<transcript>` lines (used by cloning models that want a reference transcript).
  async writeTranscript(name, transcript) {
    const file = path.join(this.voiceDir(), 'prompt_text');
    let lines = [];
    try { lines = (await fsp.readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean); } catch { /* none yet */ }
    lines = lines.filter((l) => l.split('|')[0] !== name);
    if (transcript && String(transcript).trim()) lines.push(`${name}|${String(transcript).replace(/[\r\n|]+/g, ' ').trim()}`);
    await fsp.writeFile(file, lines.join('\n') + (lines.length ? '\n' : ''));
  }
}
