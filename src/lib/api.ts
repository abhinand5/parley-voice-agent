// Client for the Parley bridge server.
import type { BridgeSettings, CustomPersona, DuplexStatus, Endpoint, EndpointStatus, McpStatus, MemoryBundle, MemoryItem, Message, OpenAiTool, ToolSource, TtsStatus } from '../types';

async function j<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.error?.message ?? body?.error ?? `HTTP ${r.status}`);
  return body as T;
}

export const api = {
  settings: () => j<BridgeSettings>('/api/settings'),
  saveSettings: (s: Partial<BridgeSettings>) => j<BridgeSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(s) }),
  saveEndpoints: (endpoints: Endpoint[]) => j<BridgeSettings>('/api/settings', { method: 'PUT', body: JSON.stringify({ endpoints }) }),
  probe: (baseUrl: string, apiKey = '') => j<EndpointStatus>('/api/probe', { method: 'POST', body: JSON.stringify({ baseUrl, apiKey }) }),
  scan: () => j<{ found: EndpointStatus[] }>('/api/scan', { method: 'POST' }),
  endpointStatus: () => j<{ endpoints: EndpointStatus[] }>('/api/endpoints/status'),

  ttsStatus: () => j<TtsStatus>('/api/tts/status'),
  ttsStart: () => j<TtsStatus>('/api/tts/start', { method: 'POST' }),
  ttsStop: () => j<TtsStatus>('/api/tts/stop', { method: 'POST' }),
  ttsRestart: () => j<TtsStatus>('/api/tts/restart', { method: 'POST' }),
  ttsLogs: () => j<{ lines: string[] }>('/api/tts/logs'),
  voices: () => j<{ voices: string[] }>('/api/tts/voices'),
  saveVoice: (name: string, wavBase64: string, transcript?: string) =>
    j<{ voices: string[] }>('/api/tts/voices', { method: 'POST', body: JSON.stringify({ name, wavBase64, transcript }) }),
  deleteVoice: (name: string) => j<{ voices: string[] }>(`/api/tts/voices/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  voiceUrl: (name: string) => `/api/tts/voices/${encodeURIComponent(name)}`,
  btA2dp: () => j<{ switched: boolean }>('/api/audio/bt-a2dp', { method: 'POST' }).catch(() => ({ switched: false })),

  duplexStatus: () => j<DuplexStatus>('/api/duplex/status'),
  duplexStart: () => j<DuplexStatus>('/api/duplex/start', { method: 'POST' }),
  duplexStop: () => j<DuplexStatus>('/api/duplex/stop', { method: 'POST' }),
  duplexLogs: () => j<{ lines: string[] }>('/api/duplex/logs'),

  mcpStatus: () => j<McpStatus>('/api/mcp/status'),
  mcpTools: () => j<{ tools: OpenAiTool[] }>('/api/mcp/tools'),
  mcpReload: () => j<McpStatus>('/api/mcp/reload', { method: 'POST' }),
  mcpCall: (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    j<{ ok: boolean; content: string; sources: ToolSource[]; durationMs: number; error: string | null }>('/api/mcp/call', {
      method: 'POST',
      body: JSON.stringify({ name, arguments: args }),
      signal,
    }),

  // Custom personas & persistent memory
  personas: () => j<{ personas: CustomPersona[] }>('/api/personas'),
  savePersona: (p: Partial<CustomPersona> & { name: string }) =>
    j<{ persona: CustomPersona; personas: CustomPersona[] }>('/api/personas', { method: 'POST', body: JSON.stringify(p) }),
  deletePersona: (id: string, wipeMemory = false) =>
    j<{ ok: boolean; personas: CustomPersona[] }>(`/api/personas/${encodeURIComponent(id)}${wipeMemory ? '?wipeMemory=1' : ''}`, { method: 'DELETE' }),

  memoryTools: () => j<{ tools: OpenAiTool[] }>('/api/memory/tools'),
  memoryBundle: (personaId: string, personaName = '') =>
    j<MemoryBundle>(`/api/memory?personaId=${encodeURIComponent(personaId)}&personaName=${encodeURIComponent(personaName)}`),
  addMemory: (m: { scope: string; kind?: 'core' | 'episode' | 'archive'; content: string; pinned?: boolean; replaceMatch?: string }) =>
    j<{ action: string; item: MemoryItem }>('/api/memory', { method: 'POST', body: JSON.stringify(m) }),
  updateMemory: (id: string, patch: Partial<Pick<MemoryItem, 'content' | 'kind' | 'pinned'>>) =>
    j<{ item: MemoryItem }>(`/api/memory/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(patch) }),
  deleteMemory: (id: string) => j<{ ok: boolean }>(`/api/memory/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  memoryToolCall: (personaId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    j<{ ok: boolean; content: string; sources: ToolSource[]; durationMs: number; error: string | null }>('/api/memory/tool', {
      method: 'POST',
      body: JSON.stringify({ personaId, name, arguments: args }),
      signal,
    }),
  toolkitTools: () => j<{ tools: OpenAiTool[] }>('/api/toolkit/tools'),
  toolkitCall: (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    j<{ ok: boolean; content: string; sources: ToolSource[]; durationMs: number; error: string | null }>('/api/toolkit/call', {
      method: 'POST',
      body: JSON.stringify({ name, arguments: args }),
      signal,
    }),
  consolidateMemory: (payload: { personaId: string; personaName: string; messages: Pick<Message, 'role' | 'content' | 'attachments'>[]; endpointId?: string; model?: string }) =>
    j<{ ok: boolean; added?: number; episode?: string; skipped?: string; error?: string }>('/api/memory/consolidate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
