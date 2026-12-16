import { useEffect, useRef, useState } from 'react';
import { LEVELS, PERSONAS, PRACTICE_LANGUAGES, personaById, personaLabel, type PersonaRef } from '../lib/personas';
import { IconCheck, IconChevronDown, IconUsers } from './Icons';

interface Props {
  value: PersonaRef;
  onChange: (ref: PersonaRef) => void;
  onSwitchToPersonas?: () => void;
  /** smaller pill style (voice mode) */
  compact?: boolean;
}

export function PersonaPicker({ value, onChange, onSwitchToPersonas, compact }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener('mousedown', h);
    return () => window.removeEventListener('mousedown', h);
  }, [open]);

  const current = personaById(value.id);
  const pick = (id: string) => {
    const p = personaById(id);
    onChange(p.languageOptions ? { id, language: value.language ?? 'Hindi', level: value.level ?? 'Beginner' } : { id });
    if (!p.languageOptions) setOpen(false);
  };

  return (
    <div className={`persona ${compact ? 'compact' : ''}`} ref={ref}>
      <button className={compact ? 'pill persona-pill' : 'persona-btn'} onClick={() => setOpen(!open)} title="Quick chat style">
        <span className={`persona-dot p-${current.id}`} />
        <span className="persona-name">{personaLabel(value)}</span>
        <IconChevronDown size={14} />
      </button>
      {open && (
        <div className="persona-menu">
          <div className="persona-head">Quick chat style</div>
          {PERSONAS.map((p) => (
            <div key={p.id}>
              <button className={`persona-item ${p.id === value.id ? 'on' : ''}`} onClick={() => pick(p.id)}>
                <span className={`persona-dot p-${p.id}`} />
                <span className="persona-text"><b>{p.name}</b><small>{p.blurb}</small></span>
                {p.id === value.id && <IconCheck size={14} />}
              </button>
              {p.languageOptions && p.id === value.id && (
                <div className="persona-opts">
                  <select value={value.language ?? 'Hindi'} onChange={(e) => onChange({ ...value, language: e.target.value })}>
                    {PRACTICE_LANGUAGES.map((l) => <option key={l}>{l}</option>)}
                  </select>
                  <select value={value.level ?? 'Beginner'} onChange={(e) => onChange({ ...value, level: e.target.value })}>
                    {LEVELS.map((l) => <option key={l}>{l}</option>)}
                  </select>
                </div>
              )}
            </div>
          ))}
          {onSwitchToPersonas && (
            <button
              className="persona-manage-btn"
              onClick={() => {
                setOpen(false);
                onSwitchToPersonas();
              }}
            >
              <IconUsers size={14} /> Open Personas workspace…
            </button>
          )}
        </div>
      )}
    </div>
  );
}
