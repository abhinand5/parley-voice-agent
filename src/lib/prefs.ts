import { useCallback, useEffect, useState } from 'react';
import type { Prefs } from '../types';

const OLD_DEFAULT_VOICE_PROMPT =
  'You are in a live spoken conversation. The user talks to you through audio. ' +
  'Reply naturally, like a person talking: keep answers short by default, ' +
  'but go longer whenever the user asks for it (a story, an explanation, step-by-step help). ' +
  'Do not use markdown, lists, headings, code blocks or emoji, because your reply will be read aloud.';

export const DEFAULT_VOICE_PROMPT =
  'You are in a live, back-and-forth spoken conversation. Your words are read aloud immediately.\n' +
  '- Keep replies genuinely short: usually 1 to 3 natural sentences (roughly 15 to 45 words). Only go longer when the user explicitly asks for a story, deep dive, or walkthrough.\n' +
  '- Lead straight into your answer or reaction. Never open with filler or meta-framing ("Great question", "That\'s interesting", "Honestly, ...", "So the core of it is...", "Let me reset").\n' +
  '- Never parrot or summarize what the user just said back to them. Just respond.\n' +
  '- When the user corrects a date, time, or fact, accept their exact words immediately and move forward — never repeat your mistaken version.\n' +
  '- Match their energy and register. Use contractions and everyday phrasing. If you mess up, own it casually ("Oh my bad, I misread that") instead of stiff apologies.\n' +
  '- Stop cleanly once you\'ve made your point. No tacked-on caveats ("That said, a few things to keep in mind..."), no "It\'s not X, it\'s Y" punchlines, no forced closing questions or offers to help.\n' +
  '- Write strictly for ears: no markdown, bullet lists, headings, code blocks, emoji, or "First... Second..." enumerations.';

/** Inline prosody guidance when Fish Audio S2 Pro is the active TTS engine. */
export const FISH_PROSODY_PROMPT =
  'Your TTS voice (Fish Audio S2 Pro) understands subtle delivery cues in square brackets: ' +
  '[short pause], [pause], [chuckle], [laugh], [sigh], [whisper], [softly], [excited], [warmly]. ' +
  'Use them rarely — 0 or 1 per reply, only when a genuine reaction calls for it. ' +
  'Never put a tag at the start of every reply, never stack tags, and never mention them.';

/** Web search tool guidance (added only when local MCP search tools are enabled and available). */
export const WEB_SEARCH_PROMPT =
  'Web tools: You have live internet access via local MCP tools (searxng_web_search to search, firecrawl_scrape to read a specific URL). ' +
  'Use them ONLY when genuinely needed — live or recent info (news, prices, releases, schedules), unfamiliar specifics, or URLs the user mentions. ' +
  'Do NOT search for casual chat, opinions, math, or facts you already know. ' +
  'Keep searches lean: at most 1 or 2 focused queries per turn, never repeat the exact same query, and NEVER scrape weather sites when get_weather is available.';

/** Built-in local Agent Toolkit guidance (GPU stats, instant charts, weather, Python scripts, clock). */
export const TOOLKIT_PROMPT =
  'Local agent toolkit: You have fast local tools: ' +
  'get_current_time (exact local clock/date), ' +
  'get_system_stats (instant live anonymous GPU VRAM/temps/power, CPU, RAM, and local AI stack health — ALWAYS use this instead of run_python for any GPU/hardware status question), ' +
  'render_chart (instant dark-mode interactive HTML+SVG bar/line chart + KPI cards saved as a clickable link in 2 ms — ALWAYS prefer render_chart over hand-writing raw HTML/CSS in run_python whenever the user asks for a chart or dashboard!), ' +
  'get_weather (live + 14-day multi-location weather via Open-Meteo in ONE call), ' +
  'run_python (executes concise Python 3 scripts with stdlib + Pillow for real computation, benchmarks, simulations, or data generation — keep scripts short and clean), ' +
  'and list_workspace_files. When you create a chart or file, briefly summarize the key takeaway and note that the clickable link is ready.';

export const WEB_SEARCH_VOICE_PROMPT =
  'Because the user is listening and may not be looking at the screen: whenever you decide to call a web tool, ALWAYS write a very brief, natural spoken lead-in right before the tool call (just a few words in your own voice, varied naturally to fit the moment — never a fixed robotic catchphrase) so they know you are checking. ' +
  'Then emit the tool call. Once the results come back, give the actual answer directly without repeating the lead-in, and mention a source naturally only when it adds trust.';

/** Appended to the system prompt so speech sounds right in every language. */
// Kept language-neutral on purpose: a concrete foreign-language example here made models
// sprinkle that language into unrelated conversations.

export const SPEECH_MARKUP_PROMPT =
  'Formatting note for text-to-speech (it changes formatting only, never which language you use): ' +
  'always reply in the language the user is using, and do not add words from other languages unless the user asks for them. ' +
  'Only when your reply genuinely includes a language that is normally written in a non-Latin script: write it in that native script, ' +
  'and wrap any romanization or pronunciation guide in <no_tts></no_tts> tags so it is shown on screen but not read aloud. ' +
  'Never write romanized foreign words outside those tags.';

export const DEFAULT_PREFS: Prefs = {
  endpointId: '',
  model: '',
  systemPrompt: '',
  voiceSystemPrompt: DEFAULT_VOICE_PROMPT,
  temperature: 0.7,
  topP: 0.8,
  topK: 20,
  maxTokens: 0,
  thinking: false,
  thinkingLevel: 'off',
  theme: 'system',
  autoSpeak: false,
  ttsModel: 'kokoro',
  ttsVoice: 'af_heart',
  ttsLanguage: 'auto',
  ttsFallbackModel: 'omnivoice',
  speechMarkup: true,
  speechInput: 'auto',
  asrSource: '',
  asrLanguage: 'auto',
  defaultPersona: { id: 'assistant' },
  workspace: 'chats',
  activeCustomPersonaId: '',
  voiceEngine: 'standard',
  voiceTurnMode: 'quick',
  vadPatientMs: 2500,
  vadSilenceMs: 650,
  vadSensitivity: 0.5,
  bargeIn: false,
  audioInputId: '',
  audioOutputId: '',
  sendOnEnter: true,
  voiceCaptions: true,
  webSearch: true,
  scriptsEnabled: true,
};

const KEY = 'parley.prefs.v1';

const VERSION = 8;

function load(): Prefs {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    // v2: full Chatterbox (voice cloning) became the default TTS model
    if ((saved._v ?? 1) < 2) saved.ttsModel = 'chatterbox';
    // v3: per-sentence language detection became the default
    if ((saved._v ?? 1) < 3 && (saved.ttsLanguage ?? 'en') === 'en') saved.ttsLanguage = 'auto';
    // v4: system-prompt presets became per-chat personas
    if ((saved._v ?? 1) < 4) {
      const sp = String(saved.systemPrompt ?? '');
      if (sp.startsWith('You are a warm, patient language partner')) { saved.defaultPersona = { id: 'language' }; saved.systemPrompt = ''; }
      else if (sp.startsWith('You are a Socratic tutor')) { saved.defaultPersona = { id: 'tutor' }; saved.systemPrompt = ''; }
      else if (sp.startsWith('Answer as briefly as possible')) { saved.defaultPersona = { id: 'concise' }; saved.systemPrompt = ''; }
      else if (sp.startsWith('You are an interview coach')) { saved.defaultPersona = { id: 'interview' }; saved.systemPrompt = ''; }
      else if (sp.trim()) saved.defaultPersona = { id: 'custom' };
    }
    // v5/v6: upgrade unmodified default voiceSystemPrompt to the concise, natural spoken prompt
    if ((saved._v ?? 1) < 6 && (!saved.voiceSystemPrompt || saved.voiceSystemPrompt === OLD_DEFAULT_VOICE_PROMPT || String(saved.voiceSystemPrompt).startsWith('You are in a live, back-and-forth spoken conversation.'))) {
      saved.voiceSystemPrompt = DEFAULT_VOICE_PROMPT;
    }
    // v7: migrate old Gemma defaults (1.0 / 0.95 / 64) to Qwen4 non-thinking defaults (0.7 / 0.80 / 20)
    if ((saved._v ?? 1) < 7 && saved.temperature === 1.0 && saved.topP === 0.95 && saved.topK === 64) {
      saved.temperature = 0.7;
      saved.topP = 0.8;
      saved.topK = 20;
    }
    // v8: snappier Quick VAD pause (650 ms) & map existing thinking toggle to thinkingLevel
    if ((saved._v ?? 1) < 8) {
      if (saved.vadSilenceMs === 900) saved.vadSilenceMs = 650;
      if (!saved.thinkingLevel) saved.thinkingLevel = saved.thinking ? 'low' : 'off';
    }
    return { ...DEFAULT_PREFS, ...saved };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function usePrefs() {
  const [prefs, setPrefs] = useState<Prefs>(load);
  useEffect(() => {
    try { localStorage.setItem(KEY, JSON.stringify({ ...prefs, _v: VERSION })); } catch { /* storage unavailable */ }
  }, [prefs]);
  const update = useCallback((p: Partial<Prefs>) => setPrefs((s) => ({ ...s, ...p })), []);
  return [prefs, update] as const;
}
