import { useEffect, useRef, useState } from 'react';
import { wavPeaks } from '../lib/audio';
import { routeElement } from '../lib/devices';
import { IconPause, IconPlay } from './Icons';

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export function AudioClip({ data, mime, duration, compact }: { data: string; mime: string; duration?: number; compact?: boolean }) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [peaks, setPeaks] = useState<number[] | null>(null);
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState(0);
  const [dur, setDur] = useState(duration ?? 0);
  const bars = compact ? 28 : 44;

  useEffect(() => {
    let alive = true;
    wavPeaks(data, bars).then((p) => alive && setPeaks(p)).catch(() => alive && setPeaks(Array(bars).fill(0.3)));
    return () => { alive = false; };
  }, [data, bars]);

  useEffect(() => () => audio.current?.pause(), []);

  const toggle = () => {
    if (!audio.current) {
      const a = new Audio(`data:${mime};base64,${data}`);
      a.ontimeupdate = () => setPos(a.currentTime);
      a.onloadedmetadata = () => isFinite(a.duration) && setDur(a.duration);
      a.onended = () => { setPlaying(false); setPos(0); };
      a.onpause = () => setPlaying(false);
      a.onplay = () => setPlaying(true);
      audio.current = a;
    }
    if (audio.current.paused) {
      const a = audio.current;
      void routeElement(a).then(() => a.play());
    }
    else audio.current.pause();
  };

  const seek = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!audio.current || !dur) return;
    const r = e.currentTarget.getBoundingClientRect();
    audio.current.currentTime = ((e.clientX - r.left) / r.width) * dur;
  };

  const progress = dur ? pos / dur : 0;
  return (
    <div className={`clip ${compact ? 'clip-compact' : ''}`}>
      <button className="clip-play" onClick={toggle} aria-label={playing ? 'Pause' : 'Play'}>
        {playing ? <IconPause size={14} /> : <IconPlay size={14} />}
      </button>
      <div className="clip-wave" onClick={seek}>
        {(peaks ?? Array(bars).fill(0.15)).map((p, i) => (
          <span key={i} className={i / bars < progress ? 'on' : ''} style={{ height: `${Math.max(12, p * 100)}%` }} />
        ))}
      </div>
      <span className="clip-time">{fmt(playing || pos ? pos : dur)}</span>
    </div>
  );
}
