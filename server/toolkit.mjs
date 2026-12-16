// Built-in local Agent Toolkit for Parley (zero external dependencies).
// Gives both Full-Duplex voice and text chat fast, reliable local tools:
//   - get_current_time     : exact local date/time/timezone (<1 ms)
//   - get_weather          : parallel multi-location live + 14-day forecast via Open-Meteo (~300 ms)
//   - run_python           : executes local Python 3 scripts in data/workspace/ and returns stdout + clickable file links
//   - list_workspace_files : lists files created in data/workspace/
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const TOOLKIT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_current_time',
      description: 'Get the exact current local date, weekday, time, and timezone on the user machine.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_system_stats',
      description:
        'Get live, real-time anonymous hardware telemetry for this local machine (~5 ms): primary GPU model, VRAM used/free/total (GB & %), GPU busy %, edge/junction/memory temperatures (°C), power draw (W), fan RPM, CPU model & load, system RAM, and running local AI stack status. Always use this instead of run_python/rocm-smi/nvidia-smi for GPU or system status questions.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'render_chart',
      description:
        'Instantly render a sleek, dark-mode interactive HTML+SVG dashboard/chart (bar or line chart + optional KPI stat cards and key takeaways) and save it to the workspace as a clickable link (~2 ms). ALWAYS prefer render_chart over hand-writing raw HTML/CSS inside run_python whenever the user wants a chart, comparison, or visual dashboard!',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Dashboard title (e.g. "KV-Cache VRAM Footprint (Qwen 35B-A3B)").' },
          subtitle: { type: 'string', description: 'Optional short subtitle (e.g. "AMD Radeon AI PRO R9700 · 32.6 GB VRAM").' },
          chart_type: { type: 'string', enum: ['bar', 'line'], description: 'Chart style: "bar" (grouped bars) or "line" (multi-line with points).' },
          labels: { type: 'array', items: { type: 'string' }, description: 'X-axis category labels (e.g. ["16K", "32K", "64K", "128K"]).' },
          unit: { type: 'string', description: 'Short Y-axis unit suffix (e.g. "GB", "ms", "tok/s", "°C").' },
          series: {
            type: 'array',
            description: 'One or more numeric data series matching labels length.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                values: { type: 'array', items: { type: 'number' } },
                color: { type: 'string' },
              },
              required: ['name', 'values'],
            },
          },
          metrics: {
            type: 'array',
            description: 'Optional 2-4 top KPI summary cards.',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                value: { type: 'string' },
                detail: { type: 'string' },
              },
              required: ['label', 'value'],
            },
          },
          notes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-4 concise bullet takeaways below the chart.',
          },
          filename: { type: 'string', description: 'Optional filename like "kv_cache.html".' },
        },
        required: ['title', 'labels', 'series'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description:
        'Get accurate live current weather and up to 14-day daily forecasts (min/max °C, snowfall cm, rainfall mm, precipitation %, wind km/h, sunrise/sunset) for one or more locations in parallel via Open-Meteo. Always prefer this over web scraping for weather questions.',
      parameters: {
        type: 'object',
        properties: {
          locations: {
            type: 'array',
            items: { type: 'string' },
            description: 'List of city/town/landmark names (e.g. ["Tokyo", "Zurich", "San Francisco"]).',
          },
          start_date: {
            type: 'string',
            description: 'Optional start date filter YYYY-MM-DD.',
          },
          end_date: {
            type: 'string',
            description: 'Optional end date filter YYYY-MM-DD.',
          },
        },
        required: ['locations'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_python',
      description:
        'Run a Python 3 script locally inside the Parley workspace folder (stdlib + Pillow/PIL available; no matplotlib/pandas). Use this to compute numbers, analyze data, inspect local system/GPU stats, or generate rich deliverables (self-contained dark-themed interactive HTML dashboards with inline SVG charts, Markdown checklists, CSVs, JSON, or PIL PNGs). Any file written to the current working directory is automatically returned to the user as a clickable link.',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Short 2-5 word label describing what the script does (e.g. "Compute KV-cache footprint").',
          },
          code: {
            type: 'string',
            description: 'Complete Python 3 source code to execute. Write any output files into the current working directory.',
          },
          timeout_sec: {
            type: 'integer',
            description: 'Max execution time in seconds (default 12, max 20).',
          },
        },
        required: ['code'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_workspace_files',
      description: 'List files previously created in the Parley workspace folder.',
      parameters: { type: 'object', properties: {} },
    },
  },
];

// Optional fallback coordinates for landmarks generic city geocoders sometimes miss
const KNOWN_PLACES = {};

const WMO = {
  0: 'Clear', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
  45: 'Fog', 48: 'Rime fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Dense drizzle',
  61: 'Light rain', 63: 'Rain', 65: 'Heavy rain',
  71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains',
  80: 'Rain showers', 81: 'Mod showers', 82: 'Heavy showers',
  85: 'Snow showers', 86: 'Heavy snow showers',
  95: 'Thunderstorm', 96: 'T-storm + hail', 99: 'Heavy T-storm',
};

async function geocode(name) {
  const clean = String(name || '').trim();
  const key = clean.toLowerCase().replace(/,.*$/, '').trim();
  if (KNOWN_PLACES[key]) return KNOWN_PLACES[key];
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(clean)}&count=1&language=en&format=json`;
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`Geocoding HTTP ${r.status}`);
  const j = await r.json();
  const hit = j?.results?.[0];
  if (!hit) return null;
  return {
    name: [hit.name, hit.admin1, hit.country].filter(Boolean).join(', '),
    lat: hit.latitude,
    lon: hit.longitude,
    elev: hit.elevation ?? null,
  };
}

async function fetchOneWeather(place, startDate, endDate) {
  const geo = await geocode(place);
  if (!geo) return `${place}: location not found`;
  const params = new URLSearchParams({
    latitude: String(geo.lat),
    longitude: String(geo.lon),
    current: 'temperature_2m,apparent_temperature,wind_speed_10m,weather_code',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum,precipitation_probability_max,wind_speed_10m_max,sunrise,sunset',
    timezone: 'auto',
    forecast_days: '14',
  });
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) return `${geo.name}: forecast HTTP ${r.status}`;
  const d = await r.json();
  const cur = d.current;
  const curLine = cur
    ? `Now: ${cur.temperature_2m}°C (feels ${cur.apparent_temperature}°C), ${WMO[cur.weather_code] ?? `code ${cur.weather_code}`}, wind ${cur.wind_speed_10m} km/h`
    : '';
  const elev = geo.elev != null ? ` (~${Math.round(geo.elev)}m)` : '';
  const lines = [`=== ${geo.name}${elev} ===`, curLine].filter(Boolean);
  const days = d.daily?.time ?? [];
  for (let i = 0; i < days.length; i++) {
    const dt = days[i];
    if (startDate && dt < startDate) continue;
    if (endDate && dt > endDate) continue;
    const cond = WMO[d.daily.weather_code[i]] ?? `code ${d.daily.weather_code[i]}`;
    const tMin = d.daily.temperature_2m_min[i];
    const tMax = d.daily.temperature_2m_max[i];
    const rain = d.daily.precipitation_sum[i];
    const snow = d.daily.snowfall_sum[i];
    const prob = d.daily.precipitation_probability_max[i];
    const wind = d.daily.wind_speed_10m_max[i];
    const extras = [];
    if (prob > 0) extras.push(`${prob}% precip`);
    if (snow > 0) extras.push(`snow ${snow}cm`);
    if (rain > 0) extras.push(`rain ${rain}mm`);
    extras.push(`wind ${wind}km/h`);
    lines.push(`  ${dt}: ${tMin}..${tMax}°C | ${cond} | ${extras.join(', ')}`);
  }
  return lines.join('\n');
}

const PCI_GPU_NAMES = {
  '0x7551': 'AMD Radeon AI PRO R9700',
  '0x13c0': 'AMD Ryzen Integrated GPU',
};

function readSysStr(p) {
  try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; }
}

function readSysNum(p) {
  const s = readSysStr(p);
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function readGpus() {
  const out = [];
  let cards = [];
  try { cards = fs.readdirSync('/sys/class/drm').filter((c) => /^card\d+$/.test(c)).sort(); } catch { return out; }
  for (const card of cards) {
    const dev = path.join('/sys/class/drm', card, 'device');
    const vramTotal = readSysNum(path.join(dev, 'mem_info_vram_total'));
    if (!vramTotal) continue;
    const vramUsed = readSysNum(path.join(dev, 'mem_info_vram_used')) ?? 0;
    const deviceId = readSysStr(path.join(dev, 'device')).toLowerCase();
    const busy = readSysNum(path.join(dev, 'gpu_busy_percent'));
    const temps = {};
    let powerW = null;
    let powerCapW = null;
    let fanRpm = null;
    try {
      const hwDir = path.join(dev, 'hwmon');
      const hwmons = fs.readdirSync(hwDir).filter((h) => h.startsWith('hwmon'));
      if (hwmons[0]) {
        const hw = path.join(hwDir, hwmons[0]);
        for (let i = 1; i <= 4; i++) {
          const val = readSysNum(path.join(hw, `temp${i}_input`));
          if (val != null) {
            const lbl = readSysStr(path.join(hw, `temp${i}_label`)) || `temp${i}`;
            temps[lbl] = +(val / 1000).toFixed(1);
          }
        }
        const pw = readSysNum(path.join(hw, 'power1_average')) ?? readSysNum(path.join(hw, 'power1_input'));
        if (pw != null) powerW = +(pw / 1e6).toFixed(1);
        const cap = readSysNum(path.join(hw, 'power1_cap'));
        if (cap != null) powerCapW = +(cap / 1e6).toFixed(0);
        fanRpm = readSysNum(path.join(hw, 'fan1_input'));
      }
    } catch { /* ignore */ }
    out.push({
      name: PCI_GPU_NAMES[deviceId] || `GPU (${deviceId || card})`,
      vramUsedGb: +(vramUsed / 1073741824).toFixed(2),
      vramTotalGb: +(vramTotal / 1073741824).toFixed(2),
      vramFreeGb: +((vramTotal - vramUsed) / 1073741824).toFixed(2),
      vramPct: +((vramUsed / vramTotal) * 100).toFixed(1),
      busyPct: busy,
      temps,
      powerW,
      powerCapW,
      fanRpm,
    });
  }
  out.sort((a, b) => b.vramTotalGb - a.vramTotalGb);
  return out;
}

async function readNvidiaGpus() {
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw,power.limit,fan.speed', '--format=csv,noheader,nounits'],
      { timeout: 2000 },
      (err, stdout) => {
        if (err || !stdout.trim()) return resolve([]);
        const gpus = [];
        for (const line of stdout.trim().split(/\r?\n/)) {
          const p = line.split(',').map((x) => x.trim());
          if (p.length < 7) continue;
          const usedMb = Number(p[1]);
          const totalMb = Number(p[2]);
          if (!Number.isFinite(totalMb) || totalMb <= 0) continue;
          const usedGb = +(usedMb / 1024).toFixed(2);
          const totalGb = +(totalMb / 1024).toFixed(2);
          gpus.push({
            name: p[0],
            vramUsedGb: usedGb,
            vramTotalGb: totalGb,
            vramFreeGb: +(totalGb - usedGb).toFixed(2),
            vramPct: +((usedMb / totalMb) * 100).toFixed(1),
            busyPct: Number.isFinite(Number(p[3])) ? Number(p[3]) : null,
            temps: Number.isFinite(Number(p[4])) ? { core: Number(p[4]) } : {},
            powerW: Number.isFinite(Number(p[5])) ? +Number(p[5]).toFixed(1) : null,
            powerCapW: Number.isFinite(Number(p[6])) ? +Number(p[6]).toFixed(0) : null,
            fanRpm: null,
          });
        }
        resolve(gpus);
      },
    );
  });
}

async function probeLocalService(name, url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(300) });
    return `${name}: ${r.ok ? 'online' : `HTTP ${r.status}`}`;
  } catch {
    return `${name}: offline`;
  }
}

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const CHART_COLORS = ['#f97316', '#38bdf8', '#a78bfa', '#34d399', '#fb7185', '#facc15'];

function fmtVal(v, unit = '') {
  const num = Number(v);
  if (!Number.isFinite(num)) return String(v);
  const abs = Math.abs(num);
  const s = abs >= 100 ? Math.round(num).toLocaleString('en-US') : abs >= 10 ? num.toFixed(1).replace(/\.0$/, '') : num.toFixed(2).replace(/\.?0+$/, '');
  const u = String(unit || '').trim();
  if (!u) return s;
  if (u === '$' || u.toUpperCase() === 'USD') return `$${s}`;
  if (u === '$/yr' || u === '$/year') return `$${s}/yr`;
  if (u === '%') return `${s}%`;
  return `${s} ${u}`;
}

function niceCeil(val) {
  if (val <= 0) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(val)));
  const frac = val / exp;
  const nice = frac <= 1 ? 1 : frac <= 1.2 ? 1.2 : frac <= 1.5 ? 1.5 : frac <= 2 ? 2 : frac <= 2.5 ? 2.5 : frac <= 3 ? 3 : frac <= 4 ? 4 : frac <= 5 ? 5 : frac <= 6 ? 6 : frac <= 8 ? 8 : 10;
  return nice * exp;
}

function buildChartHtml({ title, subtitle, chartType, labels, unit, series, metrics, notes }) {
  // Deduplicate identical series (models sometimes duplicate a 1-series bar chart to vary colors)
  const deduped = [];
  const seenSeries = new Set();
  for (const s of series) {
    const sig = JSON.stringify(s.values);
    if (seenSeries.has(sig) && series.length > 1) continue;
    seenSeries.add(sig);
    deduped.push(s);
  }
  const cleanSeries = deduped.length ? deduped : series;

  const W = 880;
  const H = 370;
  const allVals = cleanSeries.flatMap((s) => s.values.map(Number).filter(Number.isFinite));
  const rawMax = Math.max(1e-6, ...allVals, 0);
  const rawMin = Math.min(0, ...allVals);
  const yMax = niceCeil(rawMax * 1.12);
  const yMin = rawMin < 0 ? -niceCeil(Math.abs(rawMin) * 1.1) : 0;

  const tickVals = [0, 1, 2, 3, 4].map((i) => yMin + ((yMax - yMin) * i) / 4);
  const tickStrs = tickVals.map((v) => fmtVal(v, unit));
  const maxTickLen = Math.max(...tickStrs.map((t) => t.length), 4);
  const pad = { top: 28, right: 28, bottom: 54, left: Math.max(76, Math.min(130, maxTickLen * 8 + 18)) };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const yOf = (v) => pad.top + plotH - ((v - yMin) / (yMax - yMin || 1)) * plotH;

  // Gridlines (5 clean ticks)
  const gridParts = [];
  for (let i = 0; i <= 4; i++) {
    const y = yOf(tickVals[i]);
    gridParts.push(
      `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="#26262a" stroke-dasharray="${i === 0 ? '' : '3 4'}"/>`,
      `<text x="${pad.left - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#8b8b96" font-size="12" font-family="ui-monospace,SFMono-Regular,monospace">${escHtml(tickStrs[i])}</text>`,
    );
  }

  // X-axis labels
  const n = Math.max(1, labels.length);
  const stepX = plotW / n;
  const xLabels = labels.map((lbl, i) => {
    const cx = chartType === 'line' && n > 1 ? pad.left + (plotW * i) / (n - 1) : pad.left + stepX * (i + 0.5);
    return `<text x="${cx.toFixed(1)}" y="${H - 18}" text-anchor="middle" fill="#b4b4bf" font-size="12.5" font-weight="500">${escHtml(lbl)}</text>`;
  });

  // Series SVG elements
  const shapes = [];
  if (chartType === 'line') {
    cleanSeries.forEach((s, si) => {
      const col = s.color || CHART_COLORS[si % CHART_COLORS.length];
      const pts = labels.map((_, i) => {
        const v = Number(s.values[i] ?? 0);
        const x = n > 1 ? pad.left + (plotW * i) / (n - 1) : pad.left + plotW / 2;
        return { x, y: yOf(v), v, lbl: labels[i] };
      });
      const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
      shapes.push(`<path d="${d}" fill="none" stroke="${escHtml(col)}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`);
      for (const p of pts) {
        shapes.push(
          `<g><title>${escHtml(`${s.name} · ${p.lbl}: ${fmtVal(p.v, unit)}`)}</title>` +
          `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5" fill="${escHtml(col)}" stroke="#141417" stroke-width="2"/>` +
          `<text x="${p.x.toFixed(1)}" y="${(p.y - 11).toFixed(1)}" text-anchor="middle" fill="#e5e5ec" font-size="11.5" font-family="ui-monospace,SFMono-Regular,monospace">${escHtml(fmtVal(p.v, unit))}</text></g>`,
        );
      }
    });
  } else {
    const m = Math.max(1, cleanSeries.length);
    const groupW = Math.min(stepX * 0.62, m === 1 ? 84 : m * 56);
    const barGap = m > 1 ? 6 : 0;
    const barW = Math.max(14, (groupW - barGap * (m - 1)) / m);
    const baseY = yOf(0);
    labels.forEach((lbl, i) => {
      const gx = pad.left + stepX * (i + 0.5) - groupW / 2;
      cleanSeries.forEach((s, si) => {
        const v = Number(s.values[i] ?? 0);
        const col = m === 1 ? CHART_COLORS[i % CHART_COLORS.length] : (s.color || CHART_COLORS[si % CHART_COLORS.length]);
        const x = gx + si * (barW + barGap);
        const y = v >= 0 ? yOf(v) : baseY;
        const h = Math.max(4, Math.abs(yOf(v) - baseY));
        shapes.push(
          `<g><title>${escHtml(`${s.name} · ${lbl}: ${fmtVal(v, unit)}`)}</title>` +
          `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="7" fill="${escHtml(col)}" opacity="0.93"/>` +
          `<text x="${(x + barW / 2).toFixed(1)}" y="${(y - 8).toFixed(1)}" text-anchor="middle" fill="#e5e5ec" font-size="12" font-weight="600" font-family="ui-monospace,SFMono-Regular,monospace">${escHtml(fmtVal(v, unit))}</text></g>`,
        );
      });
    });
  }

  const legend = cleanSeries.length > 1
    ? cleanSeries.map((s, si) => {
        const col = s.color || CHART_COLORS[si % CHART_COLORS.length];
        return `<span class="leg"><i style="background:${escHtml(col)}"></i>${escHtml(s.name)}</span>`;
      }).join('')
    : labels.map((lbl, i) => {
        const col = CHART_COLORS[i % CHART_COLORS.length];
        return `<span class="leg"><i style="background:${escHtml(col)}"></i>${escHtml(lbl)}</span>`;
      }).join('');

  const kpiHtml = metrics.length
    ? `<div class="kpis">${metrics.slice(0, 4).map((m) =>
        `<div class="kpi"><div class="kpi-l">${escHtml(m.label)}</div><div class="kpi-v">${escHtml(m.value)}</div>${m.detail ? `<div class="kpi-d">${escHtml(m.detail)}</div>` : ''}</div>`,
      ).join('')}</div>`
    : '';

  const notesHtml = notes.length
    ? `<div class="notes"><h3>Key Takeaways</h3><ul>${notes.map((n) => `<li>${escHtml(n)}</li>`).join('')}</ul></div>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escHtml(title)}</title>
<style>
  :root{--bg:#0e0e11;--card:#15151a;--border:#25252d;--text:#f2f2f6;--muted:#9393a0;--accent:#f97316}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--text);font-family:Inter,system-ui,-apple-system,sans-serif;padding:32px 24px;line-height:1.5}
  .wrap{max-width:960px;margin:0 auto;display:flex;flex-direction:column;gap:20px}
  .hdr{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;flex-wrap:wrap}
  h1{margin:0;font-size:26px;letter-spacing:-0.02em}
  .sub{margin:4px 0 0;color:var(--muted);font-size:14px}
  .badge{font-size:12px;color:#fb923c;background:rgba(249,115,22,.12);border:1px solid rgba(249,115,22,.28);padding:4px 10px;border-radius:99px;font-weight:500}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
  .kpi{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:16px 18px}
  .kpi-l{font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
  .kpi-v{font-size:24px;font-weight:700;margin-top:6px;font-variant-numeric:tabular-nums}
  .kpi-d{font-size:12.5px;color:var(--muted);margin-top:4px}
  .card{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:20px}
  .legend{display:flex;flex-wrap:wrap;gap:16px;margin-bottom:10px;font-size:13px;color:#d2d2dc}
  .leg{display:inline-flex;align-items:center;gap:7px}
  .leg i{width:10px;height:10px;border-radius:3px;display:inline-block}
  svg{width:100%;height:auto;display:block}
  .notes{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:16px 20px}
  .notes h3{margin:0 0 8px;font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
  .notes ul{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:6px;color:#d8d8e2;font-size:14px}
</style>
</head>
<body>
<div class="wrap">
  <div class="hdr">
    <div><h1>${escHtml(title)}</h1>${subtitle ? `<p class="sub">${escHtml(subtitle)}</p>` : ''}</div>
    <span class="badge">100% Local · Parley</span>
  </div>
  ${kpiHtml}
  <div class="card">
    <div class="legend">${legend}</div>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escHtml(title)}">
      ${gridParts.join('\n      ')}
      ${xLabels.join('\n      ')}
      ${shapes.join('\n      ')}
    </svg>
  </div>
  ${notesHtml}
</div>
</body>
</html>`;
}

function snapshotFiles(dir) {
  const map = new Map();
  try {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) map.set(name, st.mtimeMs);
      } catch { /* ignore */ }
    }
  } catch { /* empty */ }
  return map;
}

export function openToolkit(dataDir) {
  const workspaceDir = path.join(dataDir, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });

  async function execute(name, args = {}) {
    const t0 = Date.now();

    if (name === 'get_current_time') {
      const now = new Date();
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
      const formatted = now.toLocaleString('en-US', {
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
        hour: 'numeric', minute: '2-digit', second: '2-digit',
      });
      return {
        ok: true,
        content: `Current local time: ${formatted} (${tz}) | ISO: ${now.toISOString()}`,
        sources: [],
        durationMs: Date.now() - t0,
        error: null,
      };
    }

    if (name === 'get_system_stats') {
      let gpus = readGpus();
      if (!gpus.length) gpus = await readNvidiaGpus();
      const cpus = os.cpus();
      const cpuModel = (cpus[0]?.model || 'CPU').replace(/\s+/g, ' ').trim();
      const totalRamGb = +(os.totalmem() / 1073741824).toFixed(1);
      const freeRamGb = +(os.freemem() / 1073741824).toFixed(1);
      const usedRamGb = +(totalRamGb - freeRamGb).toFixed(1);
      const load = os.loadavg().map((n) => n.toFixed(2)).join(', ');
      const services = await Promise.all([
        probeLocalService('Full-Duplex', 'http://127.0.0.1:8795/health'),
        probeLocalService('Thinker EXL3', 'http://127.0.0.1:8000/health'),
        probeLocalService('ATD INT4', 'http://127.0.0.1:9300/health'),
        probeLocalService('S2-Pro Vulkan', 'http://127.0.0.1:8081/health'),
      ]);
      const lines = [];
      for (const g of gpus) {
        const tParts = Object.entries(g.temps).map(([k, v]) => `${k} ${v}°C`).join(', ');
        const pwr = g.powerW != null ? ` | Power: ${g.powerW}W${g.powerCapW ? ` / ${g.powerCapW}W` : ''}` : '';
        const fan = g.fanRpm != null ? ` | Fan: ${g.fanRpm} RPM` : '';
        const busy = g.busyPct != null ? ` | Busy: ${g.busyPct}%` : '';
        lines.push(`GPU: ${g.name} | VRAM: ${g.vramUsedGb} / ${g.vramTotalGb} GiB (${g.vramPct}%, ${g.vramFreeGb} GiB free)${busy}${tParts ? ` | Temps: ${tParts}` : ''}${pwr}${fan}`);
      }
      lines.push(`CPU: ${cpuModel} (${cpus.length} threads) | Load avg: ${load}`);
      lines.push(`RAM: ${usedRamGb} / ${totalRamGb} GiB (${freeRamGb} GiB free)`);
      lines.push(`Local AI Stack: ${services.join(' · ')}`);
      return {
        ok: true,
        content: lines.join('\n'),
        sources: [],
        durationMs: Date.now() - t0,
        error: null,
      };
    }

    if (name === 'render_chart') {
      const title = String(args.title || 'Chart').trim();
      const subtitle = typeof args.subtitle === 'string' ? args.subtitle.trim() : '';
      const chartType = args.chart_type === 'line' ? 'line' : 'bar';
      const labels = Array.isArray(args.labels) ? args.labels.map((x) => String(x)) : [];
      const unit = typeof args.unit === 'string' ? args.unit.trim() : '';
      const series = Array.isArray(args.series)
        ? args.series
            .filter((s) => s && typeof s === 'object' && Array.isArray(s.values))
            .map((s) => ({
              name: String(s.name || 'Series'),
              values: s.values.map(Number),
              color: typeof s.color === 'string' ? s.color : undefined,
            }))
        : [];
      if (!labels.length || !series.length) {
        return { ok: false, content: 'render_chart requires non-empty labels and series.', sources: [], durationMs: 0, error: 'Invalid chart data' };
      }
      const metrics = Array.isArray(args.metrics)
        ? args.metrics.filter((m) => m && typeof m === 'object').map((m) => ({
            label: String(m.label || ''),
            value: String(m.value || ''),
            detail: typeof m.detail === 'string' ? m.detail : '',
          }))
        : [];
      const notes = Array.isArray(args.notes) ? args.notes.map((x) => String(x)).filter(Boolean) : [];
      const rawName = typeof args.filename === 'string' && args.filename.trim()
        ? args.filename.trim()
        : `${title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'chart'}.html`;
      const fname = path.basename(rawName.endsWith('.html') ? rawName : `${rawName}.html`);
      await fsp.mkdir(workspaceDir, { recursive: true });
      const html = buildChartHtml({ title, subtitle, chartType, labels, unit, series, metrics, notes });
      await fsp.writeFile(path.join(workspaceDir, fname), html, 'utf8');
      const url = `/api/workspace/${encodeURIComponent(fname)}`;
      return {
        ok: true,
        content: `Chart dashboard saved: ${fname} -> ${url} (clickable chip now shown in UI).`,
        sources: [{ title: `Open ${fname}`, url, host: fname }],
        durationMs: Date.now() - t0,
        error: null,
      };
    }

    if (name === 'get_weather') {
      const locs = Array.isArray(args.locations)
        ? args.locations.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8)
        : typeof args.locations === 'string'
          ? [args.locations.trim()].filter(Boolean)
          : [];
      if (!locs.length) {
        return { ok: false, content: 'Provide at least one location.', sources: [], durationMs: 0, error: 'Missing locations' };
      }
      const startDate = typeof args.start_date === 'string' ? args.start_date.trim() : '';
      const endDate = typeof args.end_date === 'string' ? args.end_date.trim() : '';
      const blocks = await Promise.all(
        locs.map((loc) => fetchOneWeather(loc, startDate, endDate).catch((e) => `${loc}: error (${e.message})`)),
      );
      return {
        ok: true,
        content: blocks.join('\n\n'),
        sources: [{ title: 'Open-Meteo Live Forecast', url: 'https://open-meteo.com', host: 'open-meteo.com' }],
        durationMs: Date.now() - t0,
        error: null,
      };
    }

    if (name === 'list_workspace_files') {
      await fsp.mkdir(workspaceDir, { recursive: true });
      const entries = (await fsp.readdir(workspaceDir)).filter((f) => !f.startsWith('.'));
      const rows = [];
      const sources = [];
      for (const f of entries.slice(0, 40)) {
        try {
          const st = await fsp.stat(path.join(workspaceDir, f));
          if (!st.isFile()) continue;
          rows.push(`${f} (${(st.size / 1024).toFixed(1)} KB, updated ${new Date(st.mtimeMs).toLocaleString()})`);
          sources.push({ title: f, url: `/api/workspace/${encodeURIComponent(f)}`, host: f });
        } catch { /* ignore */ }
      }
      return {
        ok: true,
        content: rows.length ? `Workspace files:\n${rows.join('\n')}` : 'Workspace is empty.',
        sources: sources.slice(0, 6),
        durationMs: Date.now() - t0,
        error: null,
      };
    }

    if (name === 'run_python') {
      const code = String(args.code ?? '');
      if (!code.trim()) {
        return { ok: false, content: 'Empty Python code.', sources: [], durationMs: 0, error: 'Empty code' };
      }
      await fsp.mkdir(workspaceDir, { recursive: true });
      const timeoutMs = Math.max(1000, Math.min(20_000, (Number(args.timeout_sec) || 12) * 1000));
      const before = snapshotFiles(workspaceDir);

      const result = await new Promise((resolve) => {
        execFile(
          'python3',
          ['-c', code],
          {
            cwd: workspaceDir,
            timeout: timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' },
          },
          (err, stdout, stderr) => {
            resolve({
              ok: !err,
              code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
              killed: !!err?.killed,
              stdout: String(stdout ?? ''),
              stderr: String(stderr ?? ''),
              errMsg: err?.message ?? null,
            });
          },
        );
      });

      const after = snapshotFiles(workspaceDir);
      const created = [];
      for (const [fname, mtime] of after.entries()) {
        if (!fname.startsWith('.') && (!before.has(fname) || before.get(fname) !== mtime)) {
          created.push(fname);
        }
      }

      const sources = created.slice(0, 6).map((fname) => ({
        title: `Open ${fname}`,
        url: `/api/workspace/${encodeURIComponent(fname)}`,
        host: fname,
      }));

      const parts = [];
      if (result.stdout.trim()) parts.push(`STDOUT:\n${result.stdout.trim().slice(0, 6000)}`);
      if (result.stderr.trim()) parts.push(`STDERR:\n${result.stderr.trim().slice(0, 2000)}`);
      if (created.length) {
        parts.push(`FILES CREATED (clickable in UI): ${created.map((f) => `${f} -> /api/workspace/${encodeURIComponent(f)}`).join(', ')}`);
      }
      if (!parts.length) parts.push(result.ok ? '(Script completed with no output)' : `Error: ${result.errMsg}`);

      return {
        ok: result.ok,
        content: parts.join('\n\n'),
        sources,
        durationMs: Date.now() - t0,
        error: result.ok ? null : (result.killed ? `Timed out after ${timeoutMs / 1000}s` : (result.stderr.trim().slice(0, 200) || result.errMsg)),
      };
    }

    return { ok: false, content: `Unknown toolkit tool: ${name}`, sources: [], durationMs: 0, error: 'Unknown tool' };
  }

  function resolveWorkspaceFile(relName) {
    const clean = path.basename(String(relName || ''));
    if (!clean || clean.startsWith('.')) return null;
    const full = path.join(workspaceDir, clean);
    return fs.existsSync(full) && fs.statSync(full).isFile() ? full : null;
  }

  return {
    tools: TOOLKIT_TOOLS,
    execute,
    workspaceDir,
    resolveWorkspaceFile,
  };
}
