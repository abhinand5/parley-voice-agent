import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { Attachment, ThinkingLevel } from '../types';
import { fileToClip, MAX_CLIP_SEC, Mic, toBase64 } from '../lib/audio';
import { uid } from '../lib/db';
import { AudioClip } from './AudioClip';
import { IconBrain, IconCheck, IconFile, IconGlobe, IconMic, IconPaperclip, IconSend, IconStop, IconTerminal, IconWave, IconX } from './Icons';

const TEXT_EXT = /\.(txt|md|markdown|json|csv|tsv|ya?ml|toml|xml|html?|css|js|jsx|ts|tsx|py|rs|go|java|c|cc|cpp|h|hpp|cs|rb|php|sh|ps1|bat|sql|log|ini|cfg|env)$/i;

export interface ComposerHandle {
  addFiles: (files: FileList | File[]) => void;
  focus: () => void;
}

interface Props {
  streaming: boolean;
  canAudio: boolean | null;
  audioHint: string;
  context?: React.ReactNode;
  canVision: boolean | null;
  thinkingLevel: ThinkingLevel;
  webSearch: boolean;
  webAvailable: boolean;
  scriptsEnabled: boolean;
  scriptsAvailable: boolean;
  sendOnEnter: boolean;
  onCycleThinking: () => void;
  onToggleWebSearch: () => void;
  onToggleScripts: () => void;
  onSend: (text: string, attachments: Attachment[]) => void;
  onStop: () => void;
  onVoiceMode: () => void;
  onError: (m: string) => void;
}

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export const Composer = forwardRef<ComposerHandle, Props>(function Composer(p, ref) {
  const [text, setText] = useState('');
  const [atts, setAtts] = useState<Attachment[]>([]);
  const [recording, setRecording] = useState(false);
  const [levels, setLevels] = useState<number[]>([]);
  const [elapsed, setElapsed] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const mic = useRef<Mic | null>(null);
  const sendAfterStop = useRef(false);
  // latest values for callbacks fired from the mic (which close over an older render)
  const live = useRef({ text, atts, p });
  live.current = { text, atts, p };

  useEffect(() => {
    const fit = () => {
      const el = ta.current;
      if (!el) return;
      el.style.height = '';
      if (el.value) el.style.height = Math.min(el.scrollHeight, 260) + 'px';
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [text, recording]);

  const addFiles = useCallback(
    async (files: FileList | File[]) => {
      for (const f of Array.from(files)) {
        try {
          if (f.type.startsWith('image/')) {
            if (p.canVision === false) p.onError('This model does not report vision support — sending anyway.');
            const b64 = toBase64(await f.arrayBuffer());
            setAtts((a) => [...a, { id: uid(), kind: 'image', name: f.name, mime: f.type, data: b64 }]);
          } else if (f.type.startsWith('audio/') || f.type.startsWith('video/') || /\.(wav|mp3|m4a|ogg|opus|flac|webm|aac)$/i.test(f.name)) {
            const clip = await fileToClip(f, 16000, MAX_CLIP_SEC);
            if (clip.duration >= MAX_CLIP_SEC - 0.1) p.onError(`Audio trimmed to ${MAX_CLIP_SEC}s (model limit).`);
            setAtts((a) => [...a, { id: uid(), kind: 'audio', name: f.name, mime: 'audio/wav', data: clip.wavBase64, duration: clip.duration }]);
          } else if (f.type.startsWith('text/') || TEXT_EXT.test(f.name)) {
            const t = await f.text();
            setAtts((a) => [...a, { id: uid(), kind: 'text', name: f.name, mime: f.type || 'text/plain', data: t.slice(0, 200_000) }]);
          } else {
            p.onError(`Unsupported file type: ${f.name}`);
          }
        } catch (e) {
          p.onError(`Could not read ${f.name}: ${(e as Error).message}`);
        }
      }
    },
    [p],
  );

  useImperativeHandle(ref, () => ({ addFiles, focus: () => ta.current?.focus() }), [addFiles]);

  const submit = (extra: Attachment[] = []) => {
    const { text, atts, p } = live.current;
    const all = [...atts, ...extra];
    if (p.streaming || (!text.trim() && !all.length)) return;
    p.onSend(text.trim(), all);
    setText('');
    setAtts([]);
  };

  const startRec = async () => {
    try {
      const m = new Mic({
        mode: 'manual',
        onLevel: (rms) => setLevels((l) => [...l.slice(-59), Math.min(1, rms * 9)]),
        onUtterance: (clip) => finishRec(clip),
      });
      mic.current = m;
      await m.open();
      setRecording(true);
      setLevels([]);
      setElapsed(0);
    } catch (e) {
      p.onError(`Microphone unavailable: ${(e as Error).message}`);
      mic.current?.close();
      mic.current = null;
    }
  };

  const finishRec = (clip: ReturnType<Mic['stop']>) => {
    mic.current?.close();
    mic.current = null;
    setRecording(false);
    if (!clip || clip.duration < 0.3) return;
    const att: Attachment = { id: uid(), kind: 'audio', name: 'Voice message', mime: 'audio/wav', data: clip.wavBase64, duration: clip.duration };
    if (sendAfterStop.current) {
      sendAfterStop.current = false;
      submit([att]);
    } else {
      setAtts((a) => [...a, att]);
    }
  };

  const stopRec = (send: boolean) => {
    sendAfterStop.current = send;
    finishRec(mic.current?.stop() ?? null);
  };

  const cancelRec = () => {
    mic.current?.close();
    mic.current = null;
    setRecording(false);
  };

  useEffect(() => {
    if (!recording) return;
    const t0 = Date.now();
    const i = setInterval(() => setElapsed((Date.now() - t0) / 1000), 200);
    return () => clearInterval(i);
  }, [recording]);

  useEffect(() => () => mic.current?.close(), []);

  const canSend = !!text.trim() || atts.length > 0;
  return (
    <div className="composer-wrap">
      <div className={`composer ${recording ? 'is-recording' : ''}`}>
        {atts.length > 0 && (
          <div className="att-row">
            {atts.map((a) => (
              <div key={a.id} className={`att att-${a.kind}`}>
                {a.kind === 'image' && <img src={`data:${a.mime};base64,${a.data}`} alt={a.name} />}
                {a.kind === 'audio' && <AudioClip data={a.data} mime={a.mime} duration={a.duration} compact />}
                {a.kind === 'text' && <><IconFile size={14} /><span>{a.name}</span></>}
                <button className="att-x" onClick={() => setAtts((x) => x.filter((y) => y.id !== a.id))} aria-label="Remove"><IconX size={12} /></button>
              </div>
            ))}
          </div>
        )}

        {recording ? (
          <div className="rec-bar">
            <button className="icon-btn" onClick={cancelRec} title="Discard"><IconX /></button>
            <span className="rec-dot" />
            <div className="rec-levels">
              {Array.from({ length: 60 }, (_, i) => levels[i - (60 - levels.length)] ?? 0).map((l, i) => (
                <span key={i} style={{ height: `${Math.max(6, l * 100)}%` }} />
              ))}
            </div>
            <span className={`rec-time ${elapsed > MAX_CLIP_SEC - 5 ? 'warn' : ''}`}>{fmt(elapsed)} / {fmt(MAX_CLIP_SEC)}</span>
            <button className="icon-btn" onClick={() => stopRec(false)} title="Attach clip"><IconCheck /></button>
            <button className="send-btn" onClick={() => stopRec(true)} title="Send now"><IconSend /></button>
          </div>
        ) : (
          <>
            <textarea
              ref={ta}
              value={text}
              placeholder="Message, or tap the mic to talk…"
              rows={1}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && (p.sendOnEnter || e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  submit();
                }
              }}
              onPaste={(e) => {
                const files = Array.from(e.clipboardData.files);
                if (files.length) { e.preventDefault(); void addFiles(files); }
              }}
            />
            <div className="composer-bar">
              <button className="icon-btn" title="Attach image, audio or text file" onClick={() => fileInput.current?.click()}><IconPaperclip /></button>
              <input ref={fileInput} type="file" multiple hidden accept="image/*,audio/*,video/*,text/*,.md,.json,.csv,.py,.ts,.js,.log" onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ''; }} />
              <button
                className={`chip ${p.thinkingLevel !== 'off' ? 'on' : ''}`}
                onClick={p.onCycleThinking}
                title="Cycle reasoning effort: Off → Low (fast) → High → XHigh"
              >
                <IconBrain size={15} /> {p.thinkingLevel === 'off' ? 'Think' : `Think · ${p.thinkingLevel}`}
              </button>
              {p.webAvailable && (
                <button className={`chip ${p.webSearch ? 'on' : ''}`} onClick={p.onToggleWebSearch} title="Allow web search & page reading via local MCP (SearXNG + Firecrawl)">
                  <IconGlobe size={15} /> Web
                </button>
              )}
              {p.scriptsAvailable && (
                <button className={`chip ${p.scriptsEnabled ? 'on' : ''}`} onClick={p.onToggleScripts} title="Allow local Python scripts, live weather forecasts, clock, and workspace files">
                  <IconTerminal size={15} /> Scripts
                </button>
              )}
              <div className="spacer" />
              {p.context}
              <button
                className="icon-btn"
                title={p.canAudio === false ? p.audioHint : 'Record a voice message'}
                onClick={startRec}
                disabled={p.streaming}
              >
                <IconMic />
              </button>
              {p.streaming ? (
                <button className="send-btn stop" onClick={p.onStop} title="Stop"><IconStop size={14} /></button>
              ) : canSend ? (
                <button className="send-btn" onClick={() => submit()} title="Send"><IconSend /></button>
              ) : (
                <button className="send-btn talk" onClick={p.onVoiceMode} title="Start voice conversation"><IconWave /></button>
              )}
            </div>
          </>
        )}
      </div>
      <div className="composer-hint">{p.audioHint}</div>
    </div>
  );
});
