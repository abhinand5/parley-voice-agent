import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { Message, ToolCallRecord } from '../types';
import { renderMarkdown, stripSpeechMarkup } from '../lib/markdown';
import { AudioClip } from './AudioClip';
import { IconBrain, IconCheck, IconChevronRight, IconCopy, IconEdit, IconFile, IconGlobe, IconRefresh, IconStop, IconTerminal, IconText, IconVolume } from './Icons';

interface Props {
  msg: Message;
  streaming: boolean;
  speaking: boolean;
  isLast: boolean;
  onRegenerate: (id: string) => void;
  onEdit: (id: string, text: string) => void;
  onSpeak: (m: Message) => void;
  onStopSpeak: () => void;
  onTranscribe: (msgId: string, attId: string) => void;
}

function CopyBtn({ text }: { text: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button
      className="icon-btn sm"
      title="Copy"
      onClick={() => {
        void navigator.clipboard.writeText(stripSpeechMarkup(text));
        setOk(true);
        setTimeout(() => setOk(false), 1200);
      }}
    >
      {ok ? <IconCheck size={15} /> : <IconCopy size={15} />}
    </button>
  );
}

function Markdown({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onClick = (e: MouseEvent) => {
      const btn = (e.target as HTMLElement).closest('.copy-code');
      if (!btn) return;
      const code = btn.closest('.codeblock')?.querySelector('code')?.textContent ?? '';
      void navigator.clipboard.writeText(code);
      btn.textContent = 'Copied';
      setTimeout(() => (btn.textContent = 'Copy'), 1200);
    };
    el.addEventListener('click', onClick);
    return () => el.removeEventListener('click', onClick);
  }, []);
  return <div ref={ref} className="md" dangerouslySetInnerHTML={{ __html: html }} />;
}

function Reasoning({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`reasoning ${open ? 'open' : ''}`}>
      <button className="reasoning-toggle" onClick={() => setOpen(!open)}>
        <IconBrain size={14} />
        <span className={live ? 'shimmer' : ''}>{live ? 'Thinking…' : 'Thought process'}</span>
        <IconChevronRight size={14} className="chev" />
      </button>
      {open && <div className="reasoning-body">{text}</div>}
    </div>
  );
}

function toolVerb(name: string, running: boolean): string {
  if (name === 'firecrawl_scrape') return running ? 'Reading' : 'Read';
  if (name === 'searxng_web_search') return running ? 'Searching' : 'Searched';
  if (name === 'memory_save') return running ? 'Remembering' : 'Remembered';
  if (name === 'memory_recall') return running ? 'Recalling' : 'Recalled';
  if (name === 'memory_forget') return running ? 'Forgetting' : 'Forgot';
  if (name === 'get_weather') return running ? 'Checking weather' : 'Checked weather';
  if (name === 'get_system_stats') return running ? 'Checking GPU & system' : 'Checked GPU & system';
  if (name === 'render_chart') return running ? 'Rendering chart' : 'Rendered chart';
  if (name === 'run_python') return running ? 'Running script' : 'Ran script';
  if (name === 'get_current_time') return running ? 'Checking time' : 'Checked time';
  if (name === 'list_workspace_files') return running ? 'Listing workspace' : 'Listed workspace';
  return running ? 'Running' : 'Used';
}

const TOOLKIT_NAMES = new Set(['get_current_time', 'get_system_stats', 'render_chart', 'get_weather', 'run_python', 'list_workspace_files']);

function SearchActivity({ calls }: { calls: ToolCallRecord[] }) {
  const [open, setOpen] = useState(false);
  const running = calls.find((c) => c.status === 'running');
  const allSources = useMemo(() => {
    const seen = new Set<string>();
    const out: { title: string; url: string; host: string }[] = [];
    for (const c of calls) {
      for (const s of c.sources ?? []) {
        if (!seen.has(s.url)) { seen.add(s.url); out.push(s); }
      }
    }
    return out;
  }, [calls]);

  const hasToolkit = calls.some((c) => TOOLKIT_NAMES.has(c.name));
  const allWeb = calls.every((c) => c.name === 'searxng_web_search' || c.name === 'firecrawl_scrape');
  const summary = running
    ? `${toolVerb(running.name, true)} ${running.name === 'searxng_web_search' ? `“${running.label}”` : running.label}…`
    : calls.length === 1
      ? `${toolVerb(calls[0].name, false)} ${calls[0].name === 'searxng_web_search' ? `“${calls[0].label}”` : calls[0].label}${allSources.length ? ` · ${allSources.length} ${hasToolkit && !allWeb ? 'file' : 'source'}${allSources.length === 1 ? '' : 's'}` : ''}`
      : `${allWeb ? 'Used web' : 'Used tools'} ${calls.length} times${allSources.length ? ` · ${allSources.length} link${allSources.length === 1 ? '' : 's'}` : ''}`;

  return (
    <div className={`search-activity ${open ? 'open' : ''} ${running ? 'is-running' : ''}`}>
      <button className="search-toggle" onClick={() => setOpen(!open)}>
        {hasToolkit && !allWeb
          ? <IconTerminal size={14} />
          : <IconGlobe size={14} className={running ? 'spin-slow' : ''} />}
        <span className={running ? 'shimmer' : ''}>{summary}</span>
        <IconChevronRight size={14} className="chev" />
      </button>
      {open && (
        <div className="search-body">
          {calls.map((c) => (
            <div key={c.id} className="search-row">
              <div className="search-row-head">
                <span className={`dot ${c.status === 'done' ? 'ok' : c.status === 'running' ? 'warn' : 'off'}`} />
                <span className="search-row-verb">{toolVerb(c.name, c.status === 'running')}</span>
                <span className="search-row-query">{c.label}</span>
                {c.durationMs != null && <span className="search-row-ms">{(c.durationMs / 1000).toFixed(1)}s</span>}
              </div>
              {c.error && <div className="search-row-err">{c.error}</div>}
              {c.sources && c.sources.length > 0 && (
                <div className="search-sources">
                  {c.sources.slice(0, 6).map((s) => (
                    <a key={s.url} href={s.url} target="_blank" rel="noreferrer noopener" className="source-chip" title={s.title}>
                      <span className="source-host">{s.host}</span>
                      <span className="source-title">{s.title}</span>
                    </a>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export const MessageItem = memo(function MessageItem({ msg, streaming, speaking, isLast, onRegenerate, onEdit, onSpeak, onStopSpeak, onTranscribe }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(msg.content);

  if (msg.role === 'user') {
    const audio = msg.attachments?.filter((a) => a.kind === 'audio') ?? [];
    const images = msg.attachments?.filter((a) => a.kind === 'image') ?? [];
    const files = msg.attachments?.filter((a) => a.kind === 'text') ?? [];
    return (
      <div className="msg msg-user">
        <div className="user-stack">
          {images.length > 0 && (
            <div className="user-images">
              {images.map((a) => <img key={a.id} src={`data:${a.mime};base64,${a.data}`} alt={a.name} />)}
            </div>
          )}
          {audio.map((a) => (
            <div key={a.id} className="bubble bubble-audio">
              <AudioClip data={a.data} mime={a.mime} duration={a.duration} />
              {a.transcript ? (
                <div className={`transcript ${a.transcript === '…' ? 'shimmer' : ''}`}>{a.transcript === '…' ? 'Transcribing…' : a.transcript}</div>
              ) : (
                <button className="link-btn" onClick={() => onTranscribe(msg.id, a.id)}><IconText size={13} /> Show transcript</button>
              )}
            </div>
          ))}
          {files.map((a) => <div key={a.id} className="file-chip"><IconFile size={14} />{a.name}</div>)}
          {editing ? (
            <div className="bubble bubble-edit">
              <textarea value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus rows={Math.min(10, draft.split('\n').length + 1)} />
              <div className="edit-actions">
                <button className="btn ghost sm" onClick={() => setEditing(false)}>Cancel</button>
                <button className="btn primary sm" onClick={() => { setEditing(false); onEdit(msg.id, draft); }}>Send</button>
              </div>
            </div>
          ) : (
            msg.content && <div className="bubble">{msg.content}</div>
          )}
        </div>
        {!editing && (
          <div className="msg-actions right">
            {msg.content && <CopyBtn text={msg.content} />}
            <button className="icon-btn sm" title="Edit & resend" onClick={() => { setDraft(msg.content); setEditing(true); }}><IconEdit size={15} /></button>
          </div>
        )}
      </div>
    );
  }

  const live = streaming && msg.pending;
  const s = msg.stats;
  const hasRunningTool = msg.toolCalls?.some((c) => c.status === 'running');
  return (
    <div className="msg msg-assistant">
      {msg.reasoning && <Reasoning text={msg.reasoning} live={!!live && !msg.content && !hasRunningTool} />}
      {msg.toolCalls && msg.toolCalls.length > 0 && <SearchActivity calls={msg.toolCalls} />}
      {msg.content ? (
        <Markdown text={msg.content} />
      ) : live && !msg.reasoning && !hasRunningTool ? (
        <div className="typing"><span /><span /><span /></div>
      ) : null}
      {msg.error && <div className="msg-error">{msg.error}</div>}
      {!live && (
        <div className={`msg-actions ${isLast ? 'show' : ''}`}>
          {msg.content && <CopyBtn text={msg.content} />}
          {msg.content && (speaking ? (
            <button className="icon-btn sm active" title="Stop speaking" onClick={onStopSpeak}><IconStop size={13} /></button>
          ) : (
            <button className="icon-btn sm" title="Read aloud" onClick={() => onSpeak(msg)}><IconVolume size={15} /></button>
          ))}
          <button className="icon-btn sm" title="Regenerate" onClick={() => onRegenerate(msg.id)}><IconRefresh size={15} /></button>
          {s && (s.tokensPerSec || s.predictedTokens) ? (
            <span className="stats">
              {s.predictedTokens ? `${s.predictedTokens} tok` : ''}
              {s.tokensPerSec ? ` · ${s.tokensPerSec.toFixed(1)} tok/s` : ''}
              {s.ttftMs ? ` · ${(s.ttftMs / 1000).toFixed(2)}s to first token` : ''}
            </span>
          ) : null}
          {msg.model && <span className="stats model-tag">{msg.model}</span>}
        </div>
      )}
    </div>
  );
});
