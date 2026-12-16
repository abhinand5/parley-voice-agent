// OpenAI-compatible streaming chat client (works with llama.cpp, Ollama, LM Studio, vLLM, ...).
import type { GenStats, Message } from '../types';

type Part =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'input_audio'; input_audio: { data: string; format: 'wav' | 'mp3' } };

export interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ApiMessage {
  role: string;
  content: string | Part[] | null;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
  name?: string;
}

/**
 * @param audioAsText send voice clips as their transcripts (for models without audio input).
 *   Callers must make sure every clip has a `transcript` first.
 */
export function toApiMessages(messages: Message[], systemPrompt: string, audioAsText = false): ApiMessage[] {
  const out: ApiMessage[] = [];
  if (systemPrompt.trim()) out.push({ role: 'system', content: systemPrompt.trim() });
  for (const m of messages) {
    if (m.role === 'assistant') {
      if (m.error && !m.content) continue;
      out.push({ role: 'assistant', content: m.content });
      continue;
    }
    const atts = m.attachments ?? [];
    if (!atts.length) {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    // Text first, then media — Gemma recommends placing audio/images after the text.
    let text = m.content;
    if (audioAsText) {
      const spoken = atts.filter((a) => a.kind === 'audio').map((a) => a.transcript?.trim()).filter(Boolean);
      if (spoken.length) text = [...spoken, text].filter((s) => s?.trim()).join('\n\n');
    }
    for (const a of atts.filter((a) => a.kind === 'text')) {
      text += `\n\n--- ${a.name} ---\n${a.data}`;
    }
    if (audioAsText && !atts.some((a) => a.kind === 'image')) {
      out.push({ role: m.role, content: text.trim() });
      continue;
    }
    const parts: Part[] = [];
    if (text.trim()) parts.push({ type: 'text', text: text.trim() });
    for (const a of atts) {
      if (a.kind === 'image') parts.push({ type: 'image_url', image_url: { url: `data:${a.mime};base64,${a.data}` } });
      if (a.kind === 'audio' && !audioAsText) parts.push({ type: 'input_audio', input_audio: { data: a.data, format: a.mime.includes('mpeg') ? 'mp3' : 'wav' } });
    }
    out.push({ role: m.role, content: parts });
  }
  return out;
}

/** Split inline thinking (Gemma `<|channel>thought … <channel|>` or `<think>…</think>`, including prompt-prefilled `<think>`) from the answer. */
export function splitThinking(raw: string): { reasoning: string; content: string; open: boolean } {
  const pairs: [string, string][] = [
    ['<|channel>thought', '<channel|>'],
    ['<think>', '</think>'],
  ];
  for (const [open, close] of pairs) {
    const s = raw.indexOf(open);
    if (s === -1) continue;
    const e = raw.indexOf(close, s);
    if (e === -1) return { reasoning: raw.slice(s + open.length).trim(), content: raw.slice(0, s).trim(), open: true };
    return {
      reasoning: raw.slice(s + open.length, e).trim(),
      content: (raw.slice(0, s) + raw.slice(e + close.length)).trim(),
      open: false,
    };
  }
  // Qwen3.5 / Fish Thinker chat_template prefills `<think>\n` in the prompt so generated text starts with reasoning and closes with `</think>`
  const closeIdx = raw.indexOf('</think>');
  if (closeIdx !== -1) {
    return {
      reasoning: raw.slice(0, closeIdx).trim(),
      content: raw.slice(closeIdx + '</think>'.length).trim(),
      open: false,
    };
  }
  return { reasoning: '', content: raw, open: false };
}

/** Parse Qwen3.5 / Fish Thinker inline XML tool calls (`<tool_call><function=name><parameter=k>v</parameter></function></tool_call>`). */
function extractXmlToolCalls(text: string): { content: string; calls: OpenAiToolCall[] } {
  const start = text.indexOf('<tool_call>');
  if (start === -1) return { content: text, calls: [] };
  const calls: OpenAiToolCall[] = [];
  const fnRe = /<function=([^>\s]+)>([\s\S]*?)<\/function>/g;
  const paramRe = /<parameter=([^>]+)>\n?([\s\S]*?)\n?<\/parameter>/g;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = fnRe.exec(text))) {
    const name = m[1].trim();
    const body = m[2];
    const args: Record<string, unknown> = {};
    let pm: RegExpExecArray | null;
    paramRe.lastIndex = 0;
    while ((pm = paramRe.exec(body))) {
      const k = pm[1].trim();
      const v = pm[2].trim();
      if (v === 'true') args[k] = true;
      else if (v === 'false') args[k] = false;
      else if (v === 'null') args[k] = null;
      else {
        try {
          const parsed = JSON.parse(v);
          args[k] = typeof parsed === 'number' || typeof parsed === 'object' ? parsed : v;
        } catch {
          args[k] = v;
        }
      }
    }
    calls.push({
      id: `call_xml_${idx++}_${Date.now()}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    });
  }
  const cleanContent = text.slice(0, start).trim();
  return { content: cleanContent, calls };
}

export interface StreamResult {
  content: string;
  reasoning: string;
  toolCalls: OpenAiToolCall[];
  stats: GenStats;
  finishReason?: string;
}

export async function streamChat(opts: {
  endpointId: string;
  body: Record<string, unknown>;
  signal: AbortSignal;
  /** called with the *answer* text (reasoning stripped) and reasoning text */
  onUpdate: (content: string, reasoning: string, thinking: boolean) => void;
  /** called as soon as the model starts emitting a tool call */
  onToolCallDelta?: (name: string) => void;
}): Promise<StreamResult> {
  const t0 = performance.now();
  const res = await fetch(`/proxy/llm/${encodeURIComponent(opts.endpointId)}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ ...opts.body, stream: true, stream_options: { include_usage: true } }),
    signal: opts.signal,
  });
  if (!res.ok || !res.body) {
    const txt = await res.text().catch(() => '');
    let msg = txt;
    try { msg = JSON.parse(txt)?.error?.message ?? txt; } catch { /* plain text */ }
    throw new Error(msg || `HTTP ${res.status}`);
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  let raw = '';
  let serverReasoning = '';
  let ttft: number | undefined;
  const stats: GenStats = {};
  let finishReason: string | undefined;
  const toolAcc = new Map<number, OpenAiToolCall>();
  let announcedTool = false;

  const emit = () => {
    if (serverReasoning) {
      const tcStart = raw.indexOf('<tool_call>');
      opts.onUpdate(tcStart === -1 ? raw : raw.slice(0, tcStart), serverReasoning, !raw);
    } else {
      const s = splitThinking(raw);
      const tcStart = s.content.indexOf('<tool_call>');
      if (tcStart !== -1 && !announcedTool) {
        announcedTool = true;
        opts.onToolCallDelta?.('tool');
      }
      opts.onUpdate(tcStart === -1 ? s.content : s.content.slice(0, tcStart), s.reasoning, s.open);
    }
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      let chunk: any;
      try { chunk = JSON.parse(data); } catch { continue; }
      if (chunk.error) throw new Error(chunk.error.message ?? String(chunk.error));
      const choice = chunk.choices?.[0];
      const d = choice?.delta ?? {};
      const rc = d.reasoning_content ?? d.reasoning;
      if (rc || d.content) {
        ttft ??= performance.now() - t0;
        if (rc) serverReasoning += rc;
        if (d.content) raw += d.content;
        emit();
      }
      if (Array.isArray(d.tool_calls)) {
        ttft ??= performance.now() - t0;
        for (const tc of d.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          let cur = toolAcc.get(idx);
          if (!cur) {
            cur = { id: tc.id || `call_${idx}_${Date.now()}`, type: 'function', function: { name: '', arguments: '' } };
            toolAcc.set(idx, cur);
          }
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.function.name += tc.function.name;
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
          if (!announcedTool && cur.function.name) {
            announcedTool = true;
            opts.onToolCallDelta?.(cur.function.name);
          }
        }
      }
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (chunk.timings) {
        // llama.cpp: prompt_n = freshly evaluated, cache_n = reused from the KV cache
        stats.promptTokens = chunk.timings.prompt_n;
        stats.cachedTokens = chunk.timings.cache_n ?? 0;
        stats.predictedTokens = chunk.timings.predicted_n;
        stats.tokensPerSec = chunk.timings.predicted_per_second;
        stats.contextTokens = (chunk.timings.cache_n ?? 0) + (chunk.timings.prompt_n ?? 0) + (chunk.timings.predicted_n ?? 0);
      }
      if (chunk.usage && stats.predictedTokens == null) {
        stats.promptTokens = chunk.usage.prompt_tokens;
        stats.predictedTokens = chunk.usage.completion_tokens;
        stats.contextTokens = (chunk.usage.prompt_tokens ?? 0) + (chunk.usage.completion_tokens ?? 0);
      }
    }
  }
  stats.ttftMs = ttft;
  stats.totalMs = performance.now() - t0;
  if (stats.tokensPerSec == null && stats.predictedTokens && ttft != null) {
    stats.tokensPerSec = stats.predictedTokens / ((stats.totalMs - ttft) / 1000);
  }
  const final = serverReasoning ? { content: raw, reasoning: serverReasoning } : splitThinking(raw);
  let toolCalls = [...toolAcc.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => tc).filter((tc) => tc.function.name);
  let finalContent = final.content.trim();
  if (toolCalls.length === 0 && finalContent.includes('<tool_call>')) {
    const xml = extractXmlToolCalls(finalContent);
    if (xml.calls.length > 0) {
      toolCalls = xml.calls;
      finalContent = xml.content;
    }
  }
  return { content: finalContent, reasoning: final.reasoning, toolCalls, stats, finishReason };
}

/** One-shot, non-streaming helper (used for titles and transcripts). */
export async function complete(endpointId: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const res = await fetch(`/proxy/llm/${encodeURIComponent(endpointId)}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, stream: false }),
    signal,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j?.error?.message ?? `HTTP ${res.status}`);
  return splitThinking(j.choices?.[0]?.message?.content ?? '').content.trim();
}
