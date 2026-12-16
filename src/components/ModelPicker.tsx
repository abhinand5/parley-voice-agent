import { useEffect, useRef, useState } from 'react';
import type { Endpoint, EndpointStatus } from '../types';
import { IconCheck, IconChevronDown, IconPlus } from './Icons';

interface Props {
  endpoints: Endpoint[];
  statuses: Record<string, EndpointStatus>;
  endpointId: string;
  model: string;
  onPick: (endpointId: string, model: string) => void;
  onManage: () => void;
}

export function ModelPicker({ endpoints, statuses, endpointId, model, onPick, onManage }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener('mousedown', h);
    return () => window.removeEventListener('mousedown', h);
  }, [open]);

  const st = statuses[endpointId];
  const ep = endpoints.find((e) => e.id === endpointId);
  return (
    <div className="picker" ref={ref}>
      <button className="picker-btn" onClick={() => setOpen(!open)}>
        <span className={`dot ${st?.ok ? 'ok' : st ? 'off' : 'warn'}`} />
        <span className="picker-model">{model || 'Select a model'}</span>
        {ep && <span className="picker-ep">{ep.name}</span>}
        <IconChevronDown size={15} />
      </button>
      {open && (
        <div className="picker-menu">
          {endpoints.map((e) => {
            const s = statuses[e.id];
            return (
              <div key={e.id} className="picker-group">
                <div className="picker-group-title">
                  <span className={`dot ${s?.ok ? 'ok' : s ? 'off' : 'warn'}`} />
                  {e.name}
                  <span className="caps">
                    {s?.modalities?.audio && <span className="tag accent xs">audio</span>}
                    {s?.modalities?.vision && <span className="tag accent xs">vision</span>}
                  </span>
                </div>
                {s?.ok ? (
                  s.models.map((m) => (
                    <button key={m} className={`picker-item ${e.id === endpointId && m === model ? 'on' : ''}`} onClick={() => { onPick(e.id, m); setOpen(false); }}>
                      <span>{m}</span>
                      {e.id === endpointId && m === model && <IconCheck size={14} />}
                    </button>
                  ))
                ) : (
                  <div className="picker-off">{s ? `Offline — ${s.error}` : 'Checking…'}</div>
                )}
              </div>
            );
          })}
          <button className="picker-manage" onClick={() => { setOpen(false); onManage(); }}><IconPlus size={14} /> Add or manage endpoints</button>
        </div>
      )}
    </div>
  );
}
