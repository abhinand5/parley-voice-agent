// Preferred audio input/output devices, with fallback to the system default when a
// chosen device is unplugged, and automatic return when it comes back.
import { useCallback, useEffect, useState } from 'react';

let preferredInput = '';
let preferredOutput = '';
const inputSubs = new Set<() => void>();
const outputSubs = new Set<() => void>();

/** Called by the app whenever the user's device preferences change. */
export function setPreferredDevices(input: string, output: string) {
  const inChanged = input !== preferredInput;
  const outChanged = output !== preferredOutput;
  preferredInput = input;
  preferredOutput = output;
  if (inChanged) inputSubs.forEach((f) => f());
  if (outChanged) {
    outputSubs.forEach((f) => f());
    if (activeMicLabel) void recomputeOverride(); // new output may or may not clash with a Bluetooth mic
  }
}

/** Mic side: notified when the preferred input changes. */
export function onInputChange(f: () => void) {
  inputSubs.add(f);
  return () => { inputSubs.delete(f); };
}

/** Speaker side: notified when the output to use changes (preference or hands-free override). */
export function onOutputChange(f: () => void) {
  outputSubs.add(f);
  return () => { outputSubs.delete(f); };
}

async function available(kind: MediaDeviceKind): Promise<Set<string>> {
  try {
    return new Set((await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === kind).map((d) => d.deviceId));
  } catch {
    return new Set();
  }
}

/** The input to use now: the preferred one if connected, else '' (system default). */
export async function effectiveInput(): Promise<string> {
  if (!preferredInput) return '';
  return (await available('audioinput')).has(preferredInput) ? preferredInput : '';
}

// ---- Bluetooth headsets ----
// A Bluetooth headset appears twice on Windows: "Speakers (X)" (A2DP, stereo, output only) and
// "Headset (X)" (hands-free profile, with mic). While its mic is open, the radio switches to
// hands-free mode and the "Speakers" endpoint goes SILENT — output must use "Headset (X)".
let outputOverride = '';
let activeMicLabel = '';
let watching = false;

function setOutputOverride(id: string) {
  if (id === outputOverride) return;
  outputOverride = id;
  outputSubs.forEach((f) => f());
}

/** Label of the mic voice mode has open ('' when none), for the status readout. */
export const activeMic = () => activeMicLabel;

async function recomputeOverride() {
  setOutputOverride(activeMicLabel ? await handsFreeOutputFor(activeMicLabel) : '');
}

/**
 * Voice mode reports the mic it has open ('' when closed). If that's a Bluetooth headset whose
 * stereo endpoint would go silent, output is moved to its hands-free endpoint until the mic closes.
 */
export function setActiveMic(label: string) {
  activeMicLabel = label;
  if (!watching && navigator.mediaDevices?.addEventListener) {
    watching = true;
    navigator.mediaDevices.addEventListener('devicechange', () => { if (activeMicLabel) void recomputeOverride(); });
  }
  void recomputeOverride();
}

const isBluetooth = (label: string) => /bluetooth|hands-?free|bluez/i.test(label);
/** "Headset (OnePlus Buds 4) (Bluetooth)" → "OnePlus Buds 4", "Default - SRS-XB13" → "SRS-XB13" */
const physicalName = (label: string) => {
  const clean = label.replace(/^default\s*-\s*/i, '').trim();
  return clean.match(/\(([^()]+)\)/)?.[1] ?? clean;
};

/**
 * True when the active microphone is on a Bluetooth speaker/headset that also plays our audio
 * (e.g. Sony SRS-XB13, AirPods, Buds), so keeping the mic open traps Bluetooth in 8 kHz HFP mode.
 */
export async function isSharedBluetoothAudio(micLabel: string): Promise<boolean> {
  if (!micLabel) return false;
  if (isBluetooth(micLabel)) return true;
  let all: MediaDeviceInfo[] = [];
  try { all = await navigator.mediaDevices.enumerateDevices(); } catch { return false; }
  const outs = all.filter((d) => d.kind === 'audiooutput');
  const current = preferredOutput && outs.some((o) => o.deviceId === preferredOutput)
    ? outs.find((o) => o.deviceId === preferredOutput)!
    : outs.find((o) => o.deviceId === 'default') ?? outs[0];
  if (!current?.label) return false;
  const micNorm = physicalName(micLabel).toLowerCase();
  const outNorm = physicalName(current.label).toLowerCase();
  // Exclude wired USB/analog sound cards where full-duplex 48 kHz works natively
  if (/usb|analog|built-in|realtek|hdmi|earpods/i.test(micNorm)) return false;
  return !!micNorm && !!outNorm && (outNorm.includes(micNorm) || micNorm.includes(outNorm));
}

/**
 * If `micLabel` is a Bluetooth headset mic and audio would otherwise go to that same headset's
 * stereo endpoint (which is silent while the mic is open), return its hands-free output id.
 */
export async function handsFreeOutputFor(micLabel: string): Promise<string> {
  if (!isBluetooth(micLabel)) return '';
  const name = physicalName(micLabel);
  if (!name) return '';
  let all: MediaDeviceInfo[] = [];
  try { all = await navigator.mediaDevices.enumerateDevices(); } catch { return ''; }
  const outs = all.filter((d) => d.kind === 'audiooutput');
  // where would audio go right now?
  const current = preferredOutput && outs.some((o) => o.deviceId === preferredOutput)
    ? outs.find((o) => o.deviceId === preferredOutput)!
    : outs.find((o) => o.deviceId === 'default') ?? outs[0];
  if (!current || !current.label.includes(name)) return ''; // playing elsewhere (e.g. monitor) → no conflict
  // 1) the headset's own hands-free endpoint, if Windows lists it under a recognisable name
  const hf = outs.find((o) => o.deviceId !== 'default' && o.deviceId !== 'communications' && o.label.includes(name) && /^headset|hands-?free/i.test(o.label));
  if (hf && hf.deviceId !== current.deviceId) return hf.deviceId;
  // 2) Windows' default *communications* device — during a call that is the headset's hands-free channel
  if (outs.some((o) => o.deviceId === 'communications')) return 'communications';
  // 3) never stay pinned to the stereo endpoint that just went silent: follow the system default
  return 'default';
}

/** The output to use now: a hands-free override, else the preferred one if connected, else '' (system default). */
export async function effectiveOutput(): Promise<string> {
  const avail = await available('audiooutput');
  if (outputOverride && avail.has(outputOverride)) return outputOverride;
  if (!preferredOutput) return '';
  return avail.has(preferredOutput) ? preferredOutput : '';
}

export const canPickOutput = typeof (AudioContext.prototype as unknown as { setSinkId?: unknown }).setSinkId === 'function';

/** Route an <audio> element (clip previews) to the current output. */
export async function routeElement(el: HTMLMediaElement) {
  const id = await effectiveOutput();
  const m = el as HTMLMediaElement & { setSinkId?: (id: string) => Promise<void> };
  if (m.setSinkId) await m.setSinkId(id).catch(() => {});
}

export interface DeviceLists {
  inputs: MediaDeviceInfo[];
  outputs: MediaDeviceInfo[];
  /** every device including Chrome's 'default'/'communications' aliases (for status labels) */
  all: MediaDeviceInfo[];
  /** device names are hidden until the page has had microphone permission */
  needsPermission: boolean;
  refresh: () => void;
  requestPermission: () => Promise<void>;
}

/** Live list of audio devices for pickers. */
export function useAudioDevices(): DeviceLists {
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([]);
  const [allDevs, setAll] = useState<MediaDeviceInfo[]>([]);
  const refresh = useCallback(() => {
    navigator.mediaDevices?.enumerateDevices().then((all) => {
      setAll(all);
      // skip Chrome's 'default'/'communications' aliases; "System default" covers them
      const real = all.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
      setInputs(real.filter((d) => d.kind === 'audioinput'));
      setOutputs(real.filter((d) => d.kind === 'audiooutput'));
    }).catch(() => {});
  }, []);
  useEffect(() => {
    refresh();
    navigator.mediaDevices?.addEventListener('devicechange', refresh);
    return () => navigator.mediaDevices?.removeEventListener('devicechange', refresh);
  }, [refresh]);
  const requestPermission = useCallback(async () => {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach((t) => t.stop());
    refresh();
  }, [refresh]);
  const needsPermission = [...inputs, ...outputs].some((d) => !d.label) || inputs.length === 0;
  return { inputs, outputs, all: allDevs, needsPermission, refresh, requestPermission };
}
