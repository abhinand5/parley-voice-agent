// Speech-to-text for models that can't hear audio: either an audio.cpp ASR model
// or any audio-capable LLM endpoint (e.g. Gemma, which also covers Tamil).
import { fromBase64 } from './audio';
import { complete } from './llm';

export const LLM_ASR_PROMPT =
  'Transcribe the following speech segment in its original language into text in that same language, using its native script. ' +
  'Follow these specific instructions for formatting the answer:\n* Only output the transcription, with no newlines.\n* Do not translate.\n* When transcribing numbers, write the digits.';

export interface AsrSource {
  kind: 'tts' | 'llm';
  /** audio.cpp model id, or LLM model name */
  model: string;
  endpointId?: string;
}

export function parseAsrSource(s: string): AsrSource | null {
  if (s.startsWith('tts:')) return { kind: 'tts', model: s.slice(4) };
  if (s.startsWith('llm:')) {
    const [endpointId, model] = s.slice(4).split('|');
    if (endpointId && model) return { kind: 'llm', endpointId, model };
  }
  return null;
}

export async function transcribe(wavBase64: string, src: AsrSource, language: string, signal?: AbortSignal): Promise<string> {
  if (src.kind === 'llm') {
    const text = await complete(
      src.endpointId!,
      {
        model: src.model,
        temperature: 0,
        chat_template_kwargs: { enable_thinking: false },
        messages: [{ role: 'user', content: [{ type: 'text', text: LLM_ASR_PROMPT }, { type: 'input_audio', input_audio: { data: wavBase64, format: 'wav' } }] }],
      },
      signal,
    );
    return text.split('\n')[0].trim();
  }
  const form = new FormData();
  form.append('model', src.model);
  if (language && language !== 'auto') form.append('language', language);
  form.append('file', new Blob([fromBase64(wavBase64)], { type: 'audio/wav' }), 'speech.wav');
  const res = await fetch('/proxy/tts/v1/audio/transcriptions', { method: 'POST', body: form, signal });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j?.error?.message ?? j?.error ?? `HTTP ${res.status}`);
  return String(j.text ?? '').trim();
}
