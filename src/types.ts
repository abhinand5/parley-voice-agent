import type { PersonaRef } from './lib/personas';

export type Role ='user' | 'assistant' | 'system';

export interface Attachment {
  id: string;
  kind: 'image' | 'audio' | 'text';
  name: string;
  mime: string;
  /** base64 (no data: prefix) for image/audio, raw text for text */
  data: string;
  /** audio duration in seconds */
  duration?: number;
  /** transcript of an audio clip, when requested */
  transcript?: string;
}

export interface GenStats {
  /** prompt tokens evaluated this turn (excludes cache hits on llama.cpp) */
  promptTokens?: number;
  /** prompt tokens reused from the KV cache */
  cachedTokens?: number;
  /** total context occupied after this turn (prompt + cached + generated) */
  contextTokens?: number;
  predictedTokens?: number;
  tokensPerSec?: number;
  ttftMs?: number;
  totalMs?: number;
}

export interface ToolSource {
  title: string;
  url: string;
  host: string;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  /** concise display label: search query or scraped host/path */
  label: string;
  args: Record<string, unknown>;
  status: 'running' | 'done' | 'error';
  durationMs?: number;
  sources?: ToolSource[];
  error?: string;
  /** short natural lead-in spoken by the LLM right before calling the tool */
  preamble?: string;
}

export interface Message {
  id: string;
  role: Role;
  content: string;
  reasoning?: string;
  toolCalls?: ToolCallRecord[];
  attachments?: Attachment[];
  model?: string;
  stats?: GenStats;
  error?: string;
  createdAt: number;
  /** true while streaming */
  pending?: boolean;
  /** message was produced from a voice-mode turn */
  voice?: boolean;
  /** assistant reply was cut short by full-duplex barge-in */
  interrupted?: boolean;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: Message[];
  pinned?: boolean;
  /** chat-wide persona (system prompt); falls back to prefs.defaultPersona */
  persona?: PersonaRef;
  /** from the server list; messages are fetched lazily when opened */
  messageCount?: number;
  searchText?: string;
  /** true once `messages` holds the full conversation */
  loaded?: boolean;
}

export interface Endpoint {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
}

export interface EndpointStatus {
  id?: string;
  baseUrl: string;
  ok: boolean;
  kind: string;
  models: string[];
  modalities: { vision?: boolean; audio?: boolean; video?: boolean } | null;
  ctx: number | null;
  error: string | null;
  port?: number;
  label?: string;
}

export interface TtsModel {
  id: string;
  family: string;
  task: string;
  installed: boolean;
  cloning: boolean;
  streaming?: boolean;
  sampleRate?: number;
  builtinVoices?: string[];
  defaultVoice?: string | null;
}

export interface TtsStatus {
  state: 'running' | 'external' | 'starting' | 'stopped' | 'error';
  message: string;
  managed: boolean;
  pid: number | null;
  url: string;
  exeFound: boolean;
  configFound: boolean;
  backend: string | null;
  models: TtsModel[];
  voiceDir: string;
}

export interface McpServerStatus {
  name: string;
  description: string;
  state: 'stopped' | 'starting' | 'ready' | 'error';
  error: string;
  tools: string[];
}

export interface McpStatus {
  enabled: boolean;
  configPath: string;
  configError: string;
  servers: McpServerStatus[];
}

export interface CustomPersona {
  id: string;
  name: string;
  blurb: string;
  prompt: string;
  voice: string;
  color: string;
  memoryEnabled: boolean;
  shareUser: boolean;
  createdAt: number;
  updatedAt: number;
  custom: true;
}

export interface MemoryItem {
  id: string;
  scope: string;
  kind: 'core' | 'episode' | 'archive';
  content: string;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryBundle {
  personaId: string;
  memoryEnabled: boolean;
  shareUser: boolean;
  userCharLimit: number;
  personaCharLimit: number;
  userChars: number;
  personaChars: number;
  user: MemoryItem[];
  persona: MemoryItem[];
  episodes: MemoryItem[];
  archive: MemoryItem[];
  snapshot: string;
}

export interface OpenAiTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface DuplexStatus {
  state: 'running' | 'external' | 'starting' | 'stopped' | 'error';
  message: string;
  managed: boolean;
  pid: number | null;
  url: string;
  containerName?: string;
  scriptFound: boolean;
  sessions: number;
  capacity: number;
}

export interface BridgeSettings {
  endpoints: Endpoint[];
  tts: { dir: string; exe: string; config: string; url: string; autoStart: boolean };
  mcp?: { enabled: boolean; configPath: string };
  duplex?: { url: string; launchScript: string; containerName: string; autoStart: boolean };
}

export type ThinkingLevel = 'off' | 'low' | 'high' | 'xhigh';

export interface Prefs {
  endpointId: string;
  model: string;
  systemPrompt: string;
  voiceSystemPrompt: string;
  temperature: number;
  topP: number;
  /** 0 = let the server decide */
  topK: number;
  maxTokens: number;
  thinking: boolean;
  /** Qwen4 native reasoning effort level ('off' | 'low' | 'high' | 'xhigh') */
  thinkingLevel: ThinkingLevel;
  theme: 'system' | 'light' | 'dark';
  autoSpeak: boolean;
  ttsModel: string;
  ttsVoice: string;
  ttsLanguage: string;
  /** speaks languages the main TTS model can't (e.g. Tamil via OmniVoice); '' = off */
  ttsFallbackModel: string;
  /** ask the LLM to put romanizations in <no_tts> and write languages in native script */
  speechMarkup: boolean;
  /** 'auto' = native audio if the model supports it, else transcribe */
  speechInput: 'auto' | 'native' | 'transcribe';
  /** 'tts:<audio.cpp model id>' or 'llm:<endpointId>|<model>'; '' = first available */
  asrSource: string;
  /** language hint for audio.cpp ASR models ('auto' = detect) */
  asrLanguage: string;
  /** persona for new chats (the last one picked) */
  defaultPersona: PersonaRef;
  /** top-level workspace: 'chats' (general chats) vs 'personas' (custom persistent-memory personas) */
  workspace: 'chats' | 'personas';
  /** selected custom persona id inside the Personas workspace */
  activeCustomPersonaId: string;
  /** voice mode engine: 'standard' (turn-based VAD + LLM + TTS) or 'duplex' (Fish Realtime1-Mini full-duplex) */
  voiceEngine: 'standard' | 'duplex';
  /** voice mode turn-taking: end on short pause, end on long pause, or only when you tap */
  voiceTurnMode: 'quick' | 'patient' | 'tap';
  /** pause that ends a turn in Patient mode */
  vadPatientMs: number;
  /** pause that ends a turn in Quick mode */
  vadSilenceMs: number;
  vadSensitivity: number;
  bargeIn: boolean;
  /** preferred microphone / speaker deviceIds ('' = system default) */
  audioInputId: string;
  audioOutputId: string;
  sendOnEnter: boolean;
  /** show subtle Spotify-style live CC side panel in voice mode */
  voiceCaptions?: boolean;
  /** allow the model to search the web / read pages via local MCP tools when needed */
  webSearch: boolean;
  /** allow built-in local scripts toolkit (run_python, get_weather, get_current_time, workspace artifacts) */
  scriptsEnabled: boolean;
}
