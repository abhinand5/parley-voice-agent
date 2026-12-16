import { useCallback, useEffect, useState } from 'react';
import type { CustomPersona, MemoryBundle, MemoryItem } from '../types';
import { api } from '../lib/api';
import { PERSONAS, personaById } from '../lib/personas';
import { IconBrain, IconCheck, IconPin, IconPlus, IconTrash, IconX } from './Icons';

const COLORS = ['#7c6cf2', '#e06c9f', '#2db58b', '#e5923c', '#3d9cf0', '#d95b5b'];

const TEMPLATES: { label: string; prompt: string }[] = [
  {
    label: 'Friend template',
    prompt: personaById('friend').prompt({ id: 'friend' }),
  },
  {
    label: 'Tutor template',
    prompt: personaById('tutor').prompt({ id: 'tutor' }),
  },
  {
    label: 'Assistant template',
    prompt: personaById('assistant').prompt({ id: 'assistant' }),
  },
];

export interface PersonaManagerLaunch {
  kind: 'user' | 'new' | 'custom' | 'builtin';
  id?: string;
  tab?: 'profile' | 'memory';
}

interface Props {
  customPersonas: CustomPersona[];
  voices: string[];
  activePersonaId: string;
  initial?: PersonaManagerLaunch;
  onRefreshPersonas: () => Promise<void>;
  onSelectPersona: (id: string) => void;
  onClose: () => void;
  toast: (m: string, kind?: 'error' | 'ok' | 'info') => void;
}

type Selection =
  | { kind: 'user' }
  | { kind: 'new' }
  | { kind: 'custom'; id: string }
  | { kind: 'builtin'; id: string };

function fmtDate(ts: number) {
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function PersonaManager({ customPersonas, voices, activePersonaId, initial, onRefreshPersonas, onSelectPersona, onClose, toast }: Props) {
  const initialSel = (): Selection => {
    if (initial) {
      if (initial.kind === 'user') return { kind: 'user' };
      if (initial.kind === 'new') return { kind: 'new' };
      if (initial.kind === 'custom' && initial.id) return { kind: 'custom', id: initial.id };
      if (initial.kind === 'builtin' && initial.id) return { kind: 'builtin', id: initial.id };
    }
    if (customPersonas.some((p) => p.id === activePersonaId)) return { kind: 'custom', id: activePersonaId };
    if (customPersonas.length > 0) return { kind: 'custom', id: customPersonas[0].id };
    return { kind: 'new' };
  };
  const [sel, setSel] = useState<Selection>(initialSel);
  const [subTab, setSubTab] = useState<'profile' | 'memory'>(initial?.tab ?? 'profile');

  // Form state for custom persona editing/creation
  const [name, setName] = useState('');
  const [blurb, setBlurb] = useState('');
  const [prompt, setPrompt] = useState('');
  const [voice, setVoice] = useState('');
  const [color, setColor] = useState(COLORS[0]);
  const [memoryEnabled, setMemoryEnabled] = useState(true);
  const [shareUser, setShareUser] = useState(true);
  const [saving, setSaving] = useState(false);

  // Memory state
  const [bundle, setBundle] = useState<MemoryBundle | null>(null);
  const [newMem, setNewMem] = useState('');
  const [editingMemId, setEditingMemId] = useState<string | null>(null);
  const [editingMemText, setEditingMemText] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const loadMemory = useCallback(async (personaId: string, personaName = '') => {
    try {
      setBundle(await api.memoryBundle(personaId, personaName));
    } catch {
      setBundle(null);
    }
  }, []);

  useEffect(() => {
    setEditingMemId(null);
    setNewMem('');
    if (sel.kind === 'new') {
      setSubTab('profile');
      setName('');
      setBlurb('');
      setPrompt(TEMPLATES[0].prompt);
      setVoice('');
      setColor(COLORS[customPersonas.length % COLORS.length]);
      setMemoryEnabled(true);
      setShareUser(true);
      setBundle(null);
    } else if (sel.kind === 'custom') {
      const p = customPersonas.find((x) => x.id === sel.id);
      if (p) {
        setName(p.name);
        setBlurb(p.blurb);
        setPrompt(p.prompt);
        setVoice(p.voice);
        setColor(p.color || COLORS[0]);
        setMemoryEnabled(p.memoryEnabled);
        setShareUser(p.shareUser);
        void loadMemory(p.id, p.name);
      }
    } else if (sel.kind === 'builtin') {
      setSubTab('memory');
      const b = personaById(sel.id);
      void loadMemory(b.id, b.name);
    } else if (sel.kind === 'user') {
      void loadMemory('__user__', 'User Profile');
    }
  }, [sel, customPersonas, loadMemory]);

  const currentScope =
    sel.kind === 'user' ? '__user__' : sel.kind === 'custom' ? sel.id : sel.kind === 'builtin' ? sel.id : '';

  const savePersona = async (activate = false) => {
    if (!name.trim()) {
      toast('Give the persona a name first.', 'error');
      return;
    }
    setSaving(true);
    try {
      const res = await api.savePersona({
        ...(sel.kind === 'custom' ? { id: sel.id } : {}),
        name: name.trim(),
        blurb: blurb.trim(),
        prompt: prompt.trim(),
        voice,
        color,
        memoryEnabled,
        shareUser,
      });
      await onRefreshPersonas();
      setSel({ kind: 'custom', id: res.persona.id });
      if (activate) {
        onSelectPersona(res.persona.id);
        onClose();
        toast(`Switched to ${res.persona.name}`, 'ok');
      } else {
        toast(`Saved persona “${res.persona.name}”`, 'ok');
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const removePersona = async (id: string) => {
    try {
      await api.deletePersona(id, true);
      await onRefreshPersonas();
      if (activePersonaId === id) onSelectPersona('assistant');
      setSel({ kind: 'new' });
      toast('Persona and its memories deleted');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const addMem = async () => {
    if (!newMem.trim() || !currentScope) return;
    try {
      await api.addMemory({ scope: currentScope, kind: 'core', content: newMem.trim() });
      setNewMem('');
      await loadMemory(currentScope);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const togglePin = async (m: MemoryItem) => {
    try {
      await api.updateMemory(m.id, { pinned: !m.pinned });
      await loadMemory(currentScope);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const promoteArchive = async (m: MemoryItem) => {
    try {
      await api.updateMemory(m.id, { kind: 'core' });
      await loadMemory(currentScope);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const saveMemEdit = async (m: MemoryItem) => {
    if (!editingMemText.trim()) return;
    try {
      await api.updateMemory(m.id, { content: editingMemText.trim() });
      setEditingMemId(null);
      await loadMemory(currentScope);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const deleteMem = async (id: string) => {
    try {
      await api.deleteMemory(id);
      await loadMemory(currentScope);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const voiceOptions = Array.from(new Set(['agent', ...voices])).filter((v) => v && v !== 'default');

  const renderMemList = (items: MemoryItem[], emptyText: string, showPromote = false) => (
    <div className="mem-list">
      {items.length === 0 ? (
        <div className="empty-card">{emptyText}</div>
      ) : (
        items.map((m) => (
          <div key={m.id} className={`mem-row ${m.pinned ? 'pinned' : ''}`}>
            {editingMemId === m.id ? (
              <div className="mem-edit">
                <input
                  value={editingMemText}
                  onChange={(e) => setEditingMemText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void saveMemEdit(m);
                    if (e.key === 'Escape') setEditingMemId(null);
                  }}
                  autoFocus
                />
                <button className="btn primary sm" onClick={() => void saveMemEdit(m)}>Save</button>
                <button className="btn ghost sm" onClick={() => setEditingMemId(null)}>Cancel</button>
              </div>
            ) : (
              <>
                <div className="mem-body" onDoubleClick={() => { setEditingMemId(m.id); setEditingMemText(m.content); }}>
                  <span>{m.content}</span>
                  <small>{fmtDate(m.updatedAt)}</small>
                </div>
                <div className="mem-actions">
                  {showPromote ? (
                    <button className="btn ghost sm" onClick={() => void promoteArchive(m)} title="Move back into active core memory">Promote</button>
                  ) : m.kind === 'core' ? (
                    <button
                      className={`icon-btn sm ${m.pinned ? 'active' : ''}`}
                      onClick={() => void togglePin(m)}
                      title={m.pinned ? 'Unpin' : 'Pin (never demoted to archive)'}
                    >
                      <IconPin size={13} />
                    </button>
                  ) : null}
                  <button className="icon-btn sm" onClick={() => void deleteMem(m.id)} title="Delete memory">
                    <IconTrash size={13} />
                  </button>
                </div>
              </>
            )}
          </div>
        ))
      )}
    </div>
  );

  const memCount = bundle ? bundle.persona.length + bundle.episodes.length + bundle.archive.length : 0;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal modal-wide" role="dialog" aria-label="Personas & Persistent Memory">
        <nav className="modal-nav persona-nav">
          <div className="modal-title">Personas</div>
          <button
            className={sel.kind === 'new' ? 'on' : ''}
            onClick={() => setSel({ kind: 'new' })}
          >
            <IconPlus size={14} /> New persona
          </button>
          <button
            className={sel.kind === 'user' ? 'on' : ''}
            onClick={() => setSel({ kind: 'user' })}
          >
            <IconBrain size={14} /> User profile
          </button>

          {customPersonas.length > 0 && (
            <>
              <div className="nav-section">Your personas</div>
              {customPersonas.map((p) => (
                <button
                  key={p.id}
                  className={sel.kind === 'custom' && sel.id === p.id ? 'on' : ''}
                  onClick={() => setSel({ kind: 'custom', id: p.id })}
                >
                  <span className="persona-dot" style={{ background: p.color }} />
                  <span className="nav-ellipsis">{p.name}</span>
                </button>
              ))}
            </>
          )}

          <div className="nav-section">Built-in memory</div>
          {PERSONAS.filter((p) => p.id !== 'custom').slice(0, 5).map((p) => (
            <button
              key={p.id}
              className={sel.kind === 'builtin' && sel.id === p.id ? 'on' : ''}
              onClick={() => setSel({ kind: 'builtin', id: p.id })}
            >
              <span className={`persona-dot p-${p.id}`} />
              <span className="nav-ellipsis">{p.name}</span>
            </button>
          ))}
        </nav>

        <div className="modal-content">
          <button className="icon-btn modal-close" onClick={onClose} aria-label="Close"><IconX /></button>

          {sel.kind === 'user' && (
            <div className="tab-body">
              <section>
                <div className="section-head">
                  <h3>Shared user profile</h3>
                  <span className="tag">{bundle?.userChars ?? 0} / {bundle?.userCharLimit ?? 1500} chars</span>
                </div>
                <p className="muted small">
                  Facts about you that any persona with “Share user profile” enabled sees automatically (frozen at session start for 100% KV prefix caching).
                </p>
                <div className="mem-add">
                  <input
                    value={newMem}
                    onChange={(e) => setNewMem(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void addMem()}
                    placeholder="Add a durable fact about yourself (e.g. Studying CS at Georgia Tech, prefers direct answers)…"
                  />
                  <button className="btn primary sm" disabled={!newMem.trim()} onClick={() => void addMem()}>Add</button>
                </div>
                {renderMemList((bundle?.user ?? []).filter((m) => m.kind === 'core'), 'No shared user memories yet. Add one above or mention something in conversation.')}
              </section>
            </div>
          )}

          {sel.kind === 'builtin' && (
            <div className="tab-body">
              <section>
                <div className="section-head">
                  <h3>{personaById(sel.id).name} · Memory</h3>
                  <span className="tag">{bundle?.personaChars ?? 0} / {bundle?.personaCharLimit ?? 2500} chars</span>
                </div>
                <p className="muted small">
                  Persistent memory scoped exclusively to the built-in <b>{personaById(sel.id).name}</b> persona. Double-click any item to edit.
                </p>
                <div className="mem-add">
                  <input
                    value={newMem}
                    onChange={(e) => setNewMem(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void addMem()}
                    placeholder={`Add a memory for ${personaById(sel.id).name}…`}
                  />
                  <button className="btn primary sm" disabled={!newMem.trim()} onClick={() => void addMem()}>Add</button>
                </div>
                {renderMemList(bundle?.persona ?? [], 'No persona memories saved yet.')}
              </section>
              {(bundle?.episodes?.length ?? 0) > 0 && (
                <section>
                  <h3>Recent conversation summaries</h3>
                  {renderMemList(bundle?.episodes ?? [], '')}
                </section>
              )}
            </div>
          )}

          {(sel.kind === 'new' || sel.kind === 'custom') && (
            <div className="tab-body">
              <div className="section-head" style={{ marginBottom: 14 }}>
                <h3 style={{ margin: 0 }}>{sel.kind === 'new' ? 'Create custom persona' : name || 'Edit persona'}</h3>
                {sel.kind === 'custom' && (
                  <div className="seg compact">
                    <button className={subTab === 'profile' ? 'on' : ''} onClick={() => setSubTab('profile')}>Profile</button>
                    <button className={subTab === 'memory' ? 'on' : ''} onClick={() => setSubTab('memory')}>Memory ({memCount})</button>
                  </div>
                )}
              </div>

              {subTab === 'profile' ? (
                <>
                  <section>
                    <div className="form-row-2">
                      <div className="row">
                        <div className="row-label">Name</div>
                        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. friend_0" />
                      </div>
                      <div className="row">
                        <div className="row-label">Dedicated S2-Pro voice</div>
                        <select value={voice} onChange={(e) => setVoice(e.target.value)}>
                          <option value="">Default</option>
                          {voiceOptions.map((v) => <option key={v} value={v}>{v}</option>)}
                        </select>
                      </div>
                    </div>
                    <div className="row">
                      <div className="row-label">Short description</div>
                      <input value={blurb} onChange={(e) => setBlurb(e.target.value)} placeholder="Close friend who remembers everything we talk about" />
                    </div>
                    <div className="row">
                      <div className="row-label">Color</div>
                      <div className="swatch-row">
                        {COLORS.map((c) => (
                          <button
                            key={c}
                            className={`swatch ${color === c ? 'on' : ''}`}
                            style={{ background: c }}
                            onClick={() => setColor(c)}
                            aria-label={c}
                          />
                        ))}
                      </div>
                    </div>
                    <label className="row toggle-row">
                      <div>
                        <div className="row-label">Persistent memory</div>
                        <div className="row-hint">Gives this persona its own frozen core memory, FTS5 recall tool, and post-call consolidation.</div>
                      </div>
                      <button className={`switch ${memoryEnabled ? 'on' : ''}`} role="switch" aria-checked={memoryEnabled} onClick={() => setMemoryEnabled(!memoryEnabled)}><span /></button>
                    </label>
                    {memoryEnabled && (
                      <label className="row toggle-row">
                        <div>
                          <div className="row-label">Share global user profile</div>
                          <div className="row-hint">Also include your shared “About the user” profile at session start.</div>
                        </div>
                        <button className={`switch ${shareUser ? 'on' : ''}`} role="switch" aria-checked={shareUser} onClick={() => setShareUser(!shareUser)}><span /></button>
                      </label>
                    )}
                  </section>

                  <section>
                    <div className="row-top" style={{ marginBottom: 8 }}>
                      <div className="row-label">Personality & instructions</div>
                      <div className="row-actions" style={{ marginTop: 0 }}>
                        {TEMPLATES.map((t) => (
                          <button key={t.label} className="link-btn" onClick={() => setPrompt(t.prompt)}>{t.label}</button>
                        ))}
                      </div>
                    </div>
                    <textarea
                      rows={9}
                      value={prompt}
                      onChange={(e) => setPrompt(e.target.value)}
                      placeholder="Describe how this persona talks, thinks, and relates to you…"
                    />
                  </section>

                  <div className="row-actions">
                    <button className="btn primary" disabled={saving || !name.trim()} onClick={() => void savePersona(true)}>
                      <IconCheck size={14} /> {saving ? 'Saving…' : 'Save & Use'}
                    </button>
                    <button className="btn" disabled={saving || !name.trim()} onClick={() => void savePersona(false)}>
                      Save
                    </button>
                    {sel.kind === 'custom' && (
                      <button className="btn danger ghost" style={{ marginLeft: 'auto' }} onClick={() => void removePersona(sel.id)}>
                        <IconTrash size={14} /> Delete
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <section>
                    <div className="section-head">
                      <h3>Core memory</h3>
                      <span className="tag">{bundle?.personaChars ?? 0} / {bundle?.personaCharLimit ?? 2500} chars</span>
                    </div>
                    <p className="muted small">
                      Injected once at call/chat start. Older unpinned items automatically move to searchable archive when full — nothing is lost. Double-click to edit.
                    </p>
                    <div className="mem-add">
                      <input
                        value={newMem}
                        onChange={(e) => setNewMem(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && void addMem()}
                        placeholder={`Add a durable memory for ${name}…`}
                      />
                      <button className="btn primary sm" disabled={!newMem.trim()} onClick={() => void addMem()}>Add</button>
                    </div>
                    {renderMemList(bundle?.persona ?? [], 'No memories saved for this persona yet.')}
                  </section>

                  {(bundle?.episodes?.length ?? 0) > 0 && (
                    <section>
                      <h3>Recent call & chat summaries</h3>
                      {renderMemList(bundle?.episodes ?? [], '')}
                    </section>
                  )}

                  {(bundle?.archive?.length ?? 0) > 0 && (
                    <section>
                      <h3>Archival memory (FTS5 searchable via recall)</h3>
                      {renderMemList(bundle?.archive ?? [], '', true)}
                    </section>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
