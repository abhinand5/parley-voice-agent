import { useMemo, useState } from 'react';
import type { Conversation, CustomPersona } from '../types';
import { IconBrain, IconChat, IconChevronDown, IconChevronRight, IconEdit, IconPin, IconPlus, IconSearch, IconSettings, IconTrash, IconUsers } from './Icons';

interface Props {
  workspace: 'chats' | 'personas';
  onWorkspace: (w: 'chats' | 'personas') => void;
  convs: Conversation[];
  activeId: string | null;
  customPersonas: CustomPersona[];
  activeCustomPersonaId: string;
  onSelectPersona: (id: string) => void;
  onNewPersona: () => void;
  onEditPersona: (id: string, tab?: 'profile' | 'memory') => void;
  onOpenUserProfile: () => void;
  onNewPersonaSession: (personaId: string) => void;
  open: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  onRename: (id: string, t: string) => void;
  onPin: (id: string) => void;
  onSettings: () => void;
  footer: React.ReactNode;
}

function group(ts: number) {
  const d = new Date(ts);
  const now = new Date();
  const day = 86400000;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= start) return 'Today';
  if (ts >= start - day) return 'Yesterday';
  if (ts >= start - 7 * day) return 'Previous 7 days';
  if (ts >= start - 30 * day) return 'Previous 30 days';
  return d.toLocaleString(undefined, { month: 'long', year: 'numeric' });
}

export function Sidebar({
  workspace,
  onWorkspace,
  convs,
  activeId,
  customPersonas,
  activeCustomPersonaId,
  onSelectPersona,
  onNewPersona,
  onEditPersona,
  onOpenUserProfile,
  onNewPersonaSession,
  open,
  onSelect,
  onNew,
  onDelete,
  onRename,
  onPin,
  onSettings,
  footer,
}: Props) {
  const [q, setQ] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const customIds = useMemo(() => new Set(customPersonas.map((p) => p.id)), [customPersonas]);

  // Chats workspace: strictly general chats (excludes custom persona sessions)
  const chatGroups = useMemo(() => {
    if (workspace !== 'chats') return [];
    const ql = q.trim().toLowerCase();
    const list = convs
      .filter((c) => !customIds.has(c.persona?.id ?? ''))
      .filter((c) => (c.loaded ? c.messages.length : c.messageCount ?? 0) > 0)
      .filter((c) =>
        !ql ||
        c.title.toLowerCase().includes(ql) ||
        (c.loaded ? c.messages.some((m) => m.content.toLowerCase().includes(ql)) : (c.searchText ?? '').toLowerCase().includes(ql)))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const out = new Map<string, Conversation[]>();
    for (const c of list) {
      const g = c.pinned ? 'Pinned' : group(c.updatedAt);
      if (!out.has(g)) out.set(g, []);
      out.get(g)!.push(c);
    }
    const pinned = out.get('Pinned');
    if (pinned) { out.delete('Pinned'); return [['Pinned', pinned] as const, ...out.entries()]; }
    return [...out.entries()];
  }, [workspace, convs, customIds, q]);

  // Personas workspace: custom personas as collapsible folders with their own nested sessions
  const personaFolders = useMemo(() => {
    if (workspace !== 'personas') return [];
    const ql = q.trim().toLowerCase();
    return customPersonas
      .map((p) => {
        const sessions = convs
          .filter((c) => c.persona?.id === p.id)
          .filter((c) => (c.loaded ? c.messages.length : c.messageCount ?? 0) > 0)
          .filter((c) =>
            !ql ||
            p.name.toLowerCase().includes(ql) ||
            c.title.toLowerCase().includes(ql) ||
            (c.loaded ? c.messages.some((m) => m.content.toLowerCase().includes(ql)) : (c.searchText ?? '').toLowerCase().includes(ql)))
          .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt);
        const nameMatch = !ql || p.name.toLowerCase().includes(ql) || p.blurb.toLowerCase().includes(ql);
        return { persona: p, sessions, visible: nameMatch || sessions.length > 0 };
      })
      .filter((f) => f.visible);
  }, [workspace, customPersonas, convs, q]);

  const renderConvRow = (c: Conversation, nested = false) => (
    <div
      key={c.id}
      className={`conv ${nested ? 'nested' : ''} ${c.id === activeId ? 'active' : ''}`}
      onClick={() => renaming !== c.id && onSelect(c.id)}
    >
      {renaming === c.id ? (
        <input
          className="conv-rename"
          value={draft}
          autoFocus
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => { if (draft.trim()) onRename(c.id, draft.trim()); setRenaming(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setRenaming(null); }}
        />
      ) : (
        <span className="conv-title">{c.title}</span>
      )}
      <div className="conv-actions" onClick={(e) => e.stopPropagation()}>
        <button title={c.pinned ? 'Unpin' : 'Pin'} className={c.pinned ? 'on' : ''} onClick={() => onPin(c.id)}><IconPin size={13} /></button>
        <button title="Rename" onClick={() => { setDraft(c.title); setRenaming(c.id); }}><IconEdit size={13} /></button>
        <button title="Delete" onClick={() => onDelete(c.id)}><IconTrash size={13} /></button>
      </div>
    </div>
  );

  return (
    <aside className={`sidebar ${open ? 'open' : ''}`}>
      <div className="brand">
        <div className="logo"><span /><span /><span /><span /></div>
        <span className="brand-name">Parley</span>
        <div className="ws-switch" role="tablist" aria-label="Workspace">
          <button
            role="tab"
            aria-selected={workspace === 'chats'}
            className={workspace === 'chats' ? 'on' : ''}
            onClick={() => { setQ(''); onWorkspace('chats'); }}
            title="Chats — general conversations"
          >
            <IconChat size={15} />
          </button>
          <button
            role="tab"
            aria-selected={workspace === 'personas'}
            className={workspace === 'personas' ? 'on' : ''}
            onClick={() => { setQ(''); onWorkspace('personas'); }}
            title="Personas — dedicated companions with persistent memory"
          >
            <IconUsers size={15} />
          </button>
        </div>
      </div>

      {workspace === 'chats' ? (
        <>
          <button className="new-chat" onClick={onNew}><IconPlus size={16} /> New chat <kbd>Ctrl ⇧ O</kbd></button>
          <div className="search">
            <IconSearch size={15} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search chats" />
          </div>
          <div className="conv-list">
            {chatGroups.length === 0 && <div className="conv-empty">{q ? 'No matches' : 'Your conversations will appear here.'}</div>}
            {chatGroups.map(([g, items]) => (
              <div key={g} className="conv-group">
                <div className="conv-group-title">{g}</div>
                {items.map((c) => renderConvRow(c))}
              </div>
            ))}
          </div>
        </>
      ) : (
        <>
          <button className="new-chat" onClick={onNewPersona}><IconPlus size={16} /> New persona</button>
          <button className="side-nav-item" onClick={onOpenUserProfile}>
            <IconBrain size={15} />
            <span>User profile</span>
            <small>shared memory</small>
          </button>
          <div className="search">
            <IconSearch size={15} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search personas & calls" />
          </div>
          <div className="conv-list">
            {personaFolders.length === 0 ? (
              <div className="conv-empty">
                {q ? 'No matches' : 'No custom personas yet. Create one like friend_0 to keep its calls and memory separate from your chats.'}
              </div>
            ) : (
              personaFolders.map(({ persona: p, sessions }) => {
                const isCollapsed = !!collapsed[p.id];
                const isSelected = activeCustomPersonaId === p.id && !activeId;
                return (
                  <div key={p.id} className="persona-folder">
                    <div
                      className={`persona-folder-head ${isSelected ? 'active' : ''}`}
                      onClick={() => onSelectPersona(p.id)}
                    >
                      <button
                        className="folder-chev"
                        onClick={(e) => {
                          e.stopPropagation();
                          setCollapsed((c) => ({ ...c, [p.id]: !c[p.id] }));
                        }}
                        aria-label={isCollapsed ? 'Expand' : 'Collapse'}
                      >
                        {isCollapsed ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}
                      </button>
                      <span className="persona-dot" style={{ background: p.color }} />
                      <span className="persona-folder-name">{p.name}</span>
                      {sessions.length > 0 && <span className="folder-count">{sessions.length}</span>}
                      <div className="conv-actions" onClick={(e) => e.stopPropagation()}>
                        <button title={`New session with ${p.name}`} onClick={() => onNewPersonaSession(p.id)}><IconPlus size={13} /></button>
                        <button title={`Edit ${p.name} & memory`} onClick={() => onEditPersona(p.id, 'profile')}><IconEdit size={13} /></button>
                      </div>
                    </div>
                    {!isCollapsed && (
                      <div className="persona-folder-items">
                        {sessions.length === 0 ? (
                          <div className="folder-empty">No sessions yet</div>
                        ) : (
                          sessions.map((c) => renderConvRow(c, true))
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </>
      )}

      <div className="sidebar-foot">
        {footer}
        <button className="icon-btn" onClick={onSettings} title="Settings (Ctrl ,)"><IconSettings /></button>
      </div>
    </aside>
  );
}
