import { useEffect, useRef, useState } from 'react';
import type { Message } from '../types';

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));
const fmt = (n: number) => n.toLocaleString();

export interface ContextInfo {
  used: number;
  total: number | null;
  pct: number | null;
  last?: Message['stats'];
  promptEvaluated: number;
  generated: number;
  avgSpeed: number | null;
}

export function contextInfo(messages: Message[], nCtx: number | null): ContextInfo | null {
  const withStats = messages.filter((m) => m.role === 'assistant' && m.stats?.contextTokens);
  if (!withStats.length) return null;
  const last = withStats[withStats.length - 1].stats!;
  const used = last.contextTokens!;
  const speeds = withStats.map((m) => m.stats!.tokensPerSec).filter((s): s is number => !!s);
  return {
    used,
    total: nCtx,
    pct: nCtx ? Math.min(100, (used / nCtx) * 100) : null,
    last,
    promptEvaluated: withStats.reduce((a, m) => a + (m.stats!.promptTokens ?? 0), 0),
    generated: withStats.reduce((a, m) => a + (m.stats!.predictedTokens ?? 0), 0),
    avgSpeed: speeds.length ? speeds.reduce((a, b) => a + b, 0) / speeds.length : null,
  };
}

function Ring({ pct }: { pct: number }) {
  const r = 7, c = 2 * Math.PI * r;
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden>
      <circle cx="9" cy="9" r={r} fill="none" stroke="var(--border-2)" strokeWidth="2.2" />
      <circle cx="9" cy="9" r={r} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"
        strokeDasharray={`${(pct / 100) * c} ${c}`} transform="rotate(-90 9 9)" />
    </svg>
  );
}

/** Compact context-usage chip with a detail popover (like llama.cpp's web UI). */
export function ContextMeter({ info, compact }: { info: ContextInfo | null; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener('mousedown', h);
    return () => window.removeEventListener('mousedown', h);
  }, [open]);
  if (!info) return null;
  const level = info.pct == null ? '' : info.pct >= 90 ? 'danger' : info.pct >= 70 ? 'warn' : '';
  const l = info.last;
  return (
    <div className="ctx" ref={ref}>
      <button className={`ctx-chip ${level} ${compact ? 'compact' : ''}`} onClick={() => setOpen(!open)} title="Context usage">
        {info.pct != null && <Ring pct={info.pct} />}
        <span>{k(info.used)}{info.total ? ` / ${k(info.total)}` : ' tok'}</span>
      </button>
      {open && (
        <div className="ctx-pop">
          <div className="ctx-head"><b>Context</b><span>{fmt(info.used)}{info.total ? ` / ${fmt(info.total)}` : ''}</span></div>
          {info.pct != null && (
            <>
              <div className="ctx-bar"><span className={level} style={{ width: `${info.pct}%` }} /></div>
              <div className="ctx-sub"><span>{info.pct.toFixed(0)}% used</span><span>{fmt(Math.max(0, info.total! - info.used))} remaining</span></div>
            </>
          )}
          <div className="ctx-sec">Across all turns</div>
          <div className="ctx-row"><span>Prompt tokens evaluated</span><b>{fmt(info.promptEvaluated)}</b></div>
          <div className="ctx-row"><span>Tokens generated</span><b>{fmt(info.generated)}</b></div>
          {l && (
            <>
              <div className="ctx-sec">Last turn · KV cache</div>
              <div className="ctx-row">
                <span>Prompt{l.cachedTokens != null && <small>{fmt(l.promptTokens ?? 0)} fresh + {fmt(l.cachedTokens)} cached</small>}</span>
                <b>{fmt((l.promptTokens ?? 0) + (l.cachedTokens ?? 0))}</b>
              </div>
              <div className="ctx-row"><span>Generated</span><b>{fmt(l.predictedTokens ?? 0)}</b></div>
              <div className="ctx-row total"><span>KV cache total</span><b>{fmt(info.used)}</b></div>
            </>
          )}
          {info.avgSpeed && <div className="ctx-row"><span>Avg speed</span><b>{info.avgSpeed.toFixed(1)} t/s</b></div>}
        </div>
      )}
    </div>
  );
}
