import { useSyncExternalStore } from 'react';
import type { Prefs } from '../types';
import { canPickOutput, useAudioDevices } from '../lib/devices';
import { speaker } from '../lib/speech';
import { IconMic, IconRefresh, IconVolume } from './Icons';

interface Props {
  prefs: Prefs;
  update: (p: Partial<Prefs>) => void;
  compact?: boolean;
  /** label of the mic currently open (voice mode), for the status readout */
  micInUse?: string;
}

/** Microphone + speaker pickers. A chosen device that's unplugged falls back to the system default. */
export function DevicePicker({ prefs, update, compact, micInUse }: Props) {
  const d = useAudioDevices();
  const outputInUse = useSyncExternalStore((cb) => speaker.subscribe(cb), () => speaker.outputDevice);
  const missing = (list: MediaDeviceInfo[], id: string) => !!id && !list.some((x) => x.deviceId === id);
  const label = (x: MediaDeviceInfo, i: number, kind: string) => x.label || `${kind} ${i + 1}`;
  const mic = d.inputs.find((x) => x.deviceId === prefs.audioInputId);
  const btMic = /bluetooth|hands-?free/i.test(micInUse || mic?.label || '');
  const outLabel = (() => {
    const id = outputInUse || 'default';
    const dev = d.all.find((x) => x.kind === 'audiooutput' && x.deviceId === id);
    const name = dev?.label || (id === 'default' ? 'System default' : id);
    return id === 'communications' ? `${name.replace(/^communications\s*-\s*/i, '')} (call channel)` : name.replace(/^default\s*-\s*/i, 'Default: ');
  })();

  return (
    <div className={`device-picker ${compact ? 'compact' : ''}`}>
      <label className="device-row">
        <span className="device-ic"><IconMic size={15} /></span>
        <select value={prefs.audioInputId} onChange={(e) => update({ audioInputId: e.target.value })} aria-label="Microphone">
          <option value="">System default microphone</option>
          {d.inputs.map((x, i) => <option key={x.deviceId} value={x.deviceId}>{label(x, i, 'Microphone')}</option>)}
          {missing(d.inputs, prefs.audioInputId) && <option value={prefs.audioInputId}>Saved mic (disconnected, using default)</option>}
        </select>
      </label>
      <label className="device-row">
        <span className="device-ic"><IconVolume size={15} /></span>
        <select
          value={prefs.audioOutputId}
          onChange={(e) => update({ audioOutputId: e.target.value })}
          aria-label="Speaker or headphones"
          disabled={!canPickOutput}
          title={canPickOutput ? '' : 'This browser can only use the system default output'}
        >
          <option value="">System default output</option>
          {d.outputs.map((x, i) => <option key={x.deviceId} value={x.deviceId}>{label(x, i, 'Speaker')}</option>)}
          {missing(d.outputs, prefs.audioOutputId) && <option value={prefs.audioOutputId}>Saved output (disconnected, using default)</option>}
        </select>
      </label>

      <div className="device-status">
        {micInUse && <div><span>Listening with</span><b>{micInUse.replace(/^default\s*-\s*/i, '')}</b></div>}
        <div><span>Playing through</span><b>{outLabel}</b></div>
        <button className="btn sm" onClick={() => speaker.testTone()}><IconVolume size={13} /> Play test sound</button>
      </div>

      {btMic && (
        <div className="device-hint">
          Bluetooth headsets can't play high-quality audio while their mic is on. In voice mode Parley plays replies through the
          headset's call channel, which sounds like a phone call. For full-quality voices, use another mic (webcam or laptop) and keep the headset as the speaker.
        </div>
      )}
      {d.needsPermission ? (
        <button className="link-btn" onClick={() => void d.requestPermission().catch(() => {})}>
          Show device names (asks for microphone access)
        </button>
      ) : (
        !compact && (
          <button className="link-btn" onClick={d.refresh}><IconRefresh size={12} /> Refresh list</button>
        )
      )}
    </div>
  );
}
