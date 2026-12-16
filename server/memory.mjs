// Dedicated Parley Persona & Hermes-style Persistent Memory Engine (SQLite + FTS5, zero deps).
// - Custom personas CRUD (name, blurb, prompt, dedicated S2-Pro voice, color, memory flags)
// - Two-tier memory per persona + shared global User Profile ('__user__'):
//     * core    : char-capped curated notes frozen into system prompt at session start (100% KV-cache friendly)
//     * episode : concise summaries of past calls/chats (last N injected into frozen snapshot)
//     * archive : overflow/long-term memories searchable via FTS5 BM25 in <2 ms
// - Built-in OpenAI-compatible tool definitions & executor: memory_save, memory_forget, memory_recall
// - Background post-call consolidation ("sleep" pass) via Thinker or active LLM endpoint
import crypto from 'node:crypto';

export const USER_SCOPE = '__user__';
export const USER_CHAR_LIMIT = 1500;
export const PERSONA_CHAR_LIMIT = 2500;
export const EPISODE_INJECT_LIMIT = 3;

export const MEMORY_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'memory_save',
      description:
        'Save a concise, durable fact, preference, ongoing life event, or inside joke to persistent memory for future conversations. Use scope="persona" for relationship/persona-specific notes and inside jokes, or scope="user" for general facts about the user. Optionally pass replace_match to update an outdated memory in place.',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['persona', 'user'],
            description: 'Whether this memory belongs to this persona relationship or the shared user profile.',
          },
          content: {
            type: 'string',
            description: 'Short, standalone, factual note (1 sentence, <= 200 chars).',
          },
          replace_match: {
            type: 'string',
            description: 'Optional substring of an older memory to replace/update in place.',
          },
        },
        required: ['scope', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_forget',
      description: 'Remove an outdated, corrected, or unwanted memory entry matching a phrase.',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['persona', 'user', 'all'],
            description: 'Which memory store to remove from.',
          },
          query: {
            type: 'string',
            description: 'Keywords or phrase identifying the memory to delete.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_recall',
      description:
        'Search older archived memories, past call summaries, and prior conversation history for this persona when the user references something from earlier conversations not in the current memory snapshot.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Keywords or topic to recall.',
          },
          limit: {
            type: 'integer',
            description: 'Max results to return (default 6).',
          },
        },
        required: ['query'],
      },
    },
  },
];

function uid(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function slugId(name) {
  const s = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return s || uid('persona');
}

function sanitizeFtsQuery(raw) {
  const words = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u00c0-\u024f\u0900-\u0d7f\u4e00-\u9fff\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .slice(0, 8);
  if (!words.length) return '';
  return words.map((w) => `"${w}"*`).join(' OR ');
}

function contentTokens(s) {
  return new Set(
    String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9\u00c0-\u024f\u0900-\u0d7f\u4e00-\u9fff\s]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !['the', 'and', 'for', 'with', 'from', 'user', 'that', 'this', 'are', 'was', 'has', 'have'].includes(w)),
  );
}

function isNearDuplicate(a, b) {
  const ta = contentTokens(a);
  const tb = contentTokens(b);
  if (ta.size < 2 || tb.size < 2) return false;
  let overlap = 0;
  for (const w of ta) if (tb.has(w)) overlap++;
  const smaller = Math.min(ta.size, tb.size);
  const union = ta.size + tb.size - overlap;
  // Treat as same memory if >= 65% of the shorter memory's keywords are contained or Jaccard >= 0.55
  return overlap / smaller >= 0.65 || overlap / union >= 0.55;
}
function fmtShortDate(ts) {
  try {
    return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

export function openMemory(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS custom_personas (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      blurb           TEXT NOT NULL DEFAULT '',
      prompt          TEXT NOT NULL DEFAULT '',
      voice           TEXT NOT NULL DEFAULT '',
      color           TEXT NOT NULL DEFAULT '#7c6cf2',
      memory_enabled  INTEGER NOT NULL DEFAULT 1,
      share_user      INTEGER NOT NULL DEFAULT 1,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memories (
      id          TEXT PRIMARY KEY,
      scope       TEXT NOT NULL,
      kind        TEXT NOT NULL DEFAULT 'core',
      content     TEXT NOT NULL,
      pinned      INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memories_scope_kind ON memories(scope, kind, pinned DESC, updated_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      content,
      scope UNINDEXED,
      kind UNINDEXED,
      content='memories',
      content_rowid='rowid'
    );

    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content, scope, kind) VALUES (new.rowid, new.content, new.scope, new.kind);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content, scope, kind) VALUES('delete', old.rowid, old.content, old.scope, old.kind);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content, scope, kind) VALUES('delete', old.rowid, old.content, old.scope, old.kind);
      INSERT INTO memories_fts(rowid, content, scope, kind) VALUES (new.rowid, new.content, new.scope, new.kind);
    END;
  `);

  const q = {
    listPersonas: db.prepare('SELECT * FROM custom_personas ORDER BY updated_at DESC'),
    getPersona: db.prepare('SELECT * FROM custom_personas WHERE id = ?'),
    upsertPersona: db.prepare(`
      INSERT INTO custom_personas (id, name, blurb, prompt, voice, color, memory_enabled, share_user, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, blurb = excluded.blurb, prompt = excluded.prompt,
        voice = excluded.voice, color = excluded.color,
        memory_enabled = excluded.memory_enabled, share_user = excluded.share_user,
        updated_at = excluded.updated_at
    `),
    deletePersona: db.prepare('DELETE FROM custom_personas WHERE id = ?'),

    listMem: db.prepare('SELECT * FROM memories WHERE scope = ? ORDER BY pinned DESC, updated_at DESC'),
    listMemKind: db.prepare('SELECT * FROM memories WHERE scope = ? AND kind = ? ORDER BY pinned DESC, updated_at DESC'),
    getMem: db.prepare('SELECT * FROM memories WHERE id = ?'),
    insertMem: db.prepare('INSERT INTO memories (id, scope, kind, content, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    updateMem: db.prepare('UPDATE memories SET content = ?, kind = ?, pinned = ?, updated_at = ? WHERE id = ?'),
    deleteMem: db.prepare('DELETE FROM memories WHERE id = ?'),
    deleteScopeMem: db.prepare('DELETE FROM memories WHERE scope = ?'),
    searchFts: db.prepare(`
      SELECT m.id, m.scope, m.kind, m.content, m.pinned, m.created_at, m.updated_at
      FROM memories_fts f
      JOIN memories m ON f.rowid = m.rowid
      WHERE memories_fts MATCH ? AND m.scope IN (?, ?)
      ORDER BY rank LIMIT ?
    `),
    searchConvs: db.prepare(`
      SELECT id, title, updated_at, search_text, persona
      FROM conversations
      WHERE search_text LIKE ?
      ORDER BY updated_at DESC LIMIT 4
    `),
  };

  const toPersona = (r) => ({
    id: r.id,
    name: r.name,
    blurb: r.blurb,
    prompt: r.prompt,
    voice: r.voice || '',
    color: r.color || '#7c6cf2',
    memoryEnabled: !!r.memory_enabled,
    shareUser: !!r.share_user,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    custom: true,
  });

  const toMem = (r) => ({
    id: r.id,
    scope: r.scope,
    kind: r.kind,
    content: r.content,
    pinned: !!r.pinned,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

  // Keep core memory under char budget by demoting oldest unpinned core entries into searchable 'archive' (never deleting!)
  function enforceCoreBudget(scope) {
    const limit = scope === USER_SCOPE ? USER_CHAR_LIMIT : PERSONA_CHAR_LIMIT;
    const rows = q.listMemKind.all(scope, 'core');
    let total = rows.reduce((a, r) => a + r.content.length + 3, 0);
    // Demote from oldest unpinned first
    for (let i = rows.length - 1; i >= 0 && total > limit; i--) {
      if (rows[i].pinned) continue;
      q.updateMem.run(rows[i].content, 'archive', 0, rows[i].updated_at, rows[i].id);
      total -= rows[i].content.length + 3;
    }
  }

  function listPersonas() {
    return q.listPersonas.all().map(toPersona);
  }

  function getPersona(id) {
    const r = q.getPersona.get(id);
    return r ? toPersona(r) : null;
  }

  function savePersona(input) {
    const now = Date.now();
    const name = String(input?.name ?? '').trim();
    if (!name) throw Object.assign(new Error('Persona name is required'), { status: 400 });
    const existing = input.id ? q.getPersona.get(String(input.id)) : null;
    let id = existing ? existing.id : slugId(name);
    if (!existing && q.getPersona.get(id)) id = `${id}_${crypto.randomBytes(2).toString('hex')}`;
    const blurb = String(input.blurb ?? '').trim().slice(0, 140);
    const prompt = String(input.prompt ?? '').trim();
    const voice = String(input.voice ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
    const color = String(input.color ?? '#7c6cf2').trim().slice(0, 24) || '#7c6cf2';
    const memoryEnabled = input.memoryEnabled === false ? 0 : 1;
    const shareUser = input.shareUser === false ? 0 : 1;
    q.upsertPersona.run(id, name, blurb, prompt, voice, color, memoryEnabled, shareUser, existing?.created_at ?? now, now);
    return getPersona(id);
  }

  function deletePersona(id, wipeMemory = false) {
    q.deletePersona.run(id);
    if (wipeMemory) q.deleteScopeMem.run(id);
    return { ok: true };
  }

  function addMemory({ scope, kind = 'core', content, pinned = false, replaceMatch = '' }) {
    const text = String(content ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!text) throw Object.assign(new Error('Memory content is required'), { status: 400 });
    const sc = String(scope || USER_SCOPE);
    const k = ['core', 'episode', 'archive'].includes(kind) ? kind : 'core';
    const now = Date.now();

    // Check replaceMatch or exact case-insensitive duplicate in same scope
    const existing = q.listMem.all(sc);
    const matchStr = String(replaceMatch || '').trim().toLowerCase();
    if (matchStr) {
      const hit = existing.find((r) => r.content.toLowerCase().includes(matchStr));
      if (hit) {
        q.updateMem.run(text, k, hit.pinned || (pinned ? 1 : 0), now, hit.id);
        if (k === 'core') enforceCoreBudget(sc);
        return { action: 'updated', item: toMem(q.getMem.get(hit.id)) };
      }
    }
    const norm = text.toLowerCase();
    const dup = existing.find((r) => r.kind === k && (r.content.toLowerCase() === norm || (k === 'core' && isNearDuplicate(r.content, text))));
    if (dup) {
      // Keep the richer (longer) version when merging a near-duplicate core memory
      const merged = text.length >= dup.content.length ? text : dup.content;
      q.updateMem.run(merged, k === 'core' ? 'core' : dup.kind, dup.pinned || (pinned ? 1 : 0), now, dup.id);
      if (k === 'core') enforceCoreBudget(sc);
      return { action: merged === dup.content ? 'unchanged' : 'updated', item: toMem(q.getMem.get(dup.id)) };
    }

    const id = uid('mem');
    q.insertMem.run(id, sc, k, text, pinned ? 1 : 0, now, now);
    if (k === 'core') enforceCoreBudget(sc);
    return { action: 'saved', item: toMem(q.getMem.get(id)) };
  }

  function updateMemory(id, patch) {
    const cur = q.getMem.get(id);
    if (!cur) throw Object.assign(new Error('Memory not found'), { status: 404 });
    const content = patch.content !== undefined ? String(patch.content).replace(/\s+/g, ' ').trim().slice(0, 500) : cur.content;
    const kind = ['core', 'episode', 'archive'].includes(patch.kind) ? patch.kind : cur.kind;
    const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : cur.pinned;
    q.updateMem.run(content || cur.content, kind, pinned, Date.now(), id);
    if (kind === 'core') enforceCoreBudget(cur.scope);
    return toMem(q.getMem.get(id));
  }

  function deleteMemory(id) {
    q.deleteMem.run(id);
    return { ok: true };
  }

  function forgetMatching(scope, query) {
    const qStr = String(query ?? '').trim().toLowerCase();
    if (!qStr) return 0;
    const words = qStr.split(/\s+/).filter((w) => w.length >= 2);
    const scopes = scope === 'all' ? null : [scope];
    const rows = scopes
      ? scopes.flatMap((s) => q.listMem.all(s))
      : db.prepare('SELECT * FROM memories').all();
    let removed = 0;
    for (const r of rows) {
      const lc = r.content.toLowerCase();
      if (lc.includes(qStr) || (words.length >= 2 && words.every((w) => lc.includes(w)))) {
        q.deleteMem.run(r.id);
        removed++;
      }
    }
    return removed;
  }

  function recall(personaId, query, limit = 6) {
    const lim = Math.max(1, Math.min(20, Number(limit) || 6));
    const fts = sanitizeFtsQuery(query);
    const hits = [];
    if (fts) {
      try {
        for (const r of q.searchFts.all(fts, personaId, USER_SCOPE, lim)) {
          hits.push({
            source: r.scope === USER_SCOPE ? 'user_profile' : `${r.kind}`,
            date: fmtShortDate(r.updated_at),
            content: r.content,
          });
        }
      } catch {
        // Fallback to substring scan if FTS query syntax fails
      }
    }
    if (hits.length === 0) {
      const lc = String(query || '').trim().toLowerCase();
      for (const sc of [personaId, USER_SCOPE]) {
        for (const r of q.listMem.all(sc)) {
          if (!lc || r.content.toLowerCase().includes(lc)) {
            hits.push({ source: sc === USER_SCOPE ? 'user_profile' : r.kind, date: fmtShortDate(r.updated_at), content: r.content });
            if (hits.length >= lim) break;
          }
        }
      }
    }
    // Also check past conversation search_text for that persona
    const firstWord = String(query || '').trim().split(/\s+/).find((w) => w.length >= 3);
    if (firstWord && hits.length < lim) {
      try {
        const convs = q.searchConvs.all(`%${firstWord}%`);
        for (const c of convs) {
          const p = c.persona ? JSON.parse(c.persona) : null;
          if (p?.id && p.id !== personaId) continue;
          const idx = c.search_text.toLowerCase().indexOf(firstWord.toLowerCase());
          const snippet = idx >= 0
            ? c.search_text.slice(Math.max(0, idx - 80), idx + 180).replace(/\s+/g, ' ').trim()
            : c.title;
          hits.push({ source: 'past_chat', date: fmtShortDate(c.updated_at), content: `${c.title}: …${snippet}…` });
          if (hits.length >= lim) break;
        }
      } catch { /* best effort */ }
    }
    return hits.slice(0, lim);
  }

  function getMemoryBundle(personaId, personaName = '', shareUser = true) {
    const pid = String(personaId || 'assistant');
    const custom = getPersona(pid);
    const label = personaName || custom?.name || pid;
    const includeUser = custom ? custom.shareUser : shareUser;
    const memoryEnabled = custom ? custom.memoryEnabled : true;

    const userItems = q.listMem.all(USER_SCOPE).map(toMem);
    const personaAll = pid === USER_SCOPE ? [] : q.listMem.all(pid).map(toMem);
    const userCore = userItems.filter((m) => m.kind === 'core');
    const personaCore = personaAll.filter((m) => m.kind === 'core');
    const episodes = personaAll.filter((m) => m.kind === 'episode');
    const archive = personaAll.filter((m) => m.kind === 'archive');

    const userChars = userCore.reduce((a, m) => a + m.content.length, 0);
    const personaChars = personaCore.reduce((a, m) => a + m.content.length, 0);

    let snapshot = '';
    if (memoryEnabled) {
      const lines = [
        '=== PERSISTENT MEMORY (frozen snapshot at session start) ===',
        'You have persistent memory across conversations via built-in tools: memory_save, memory_forget, and memory_recall.',
        'Save genuinely durable facts, preferences, ongoing life threads, or inside jokes with memory_save (never trivial small talk, and never announce "I saved that to memory" unless asked). Use memory_recall when the user brings up something from an earlier conversation not listed below.',
      ];
      if (includeUser && userCore.length > 0) {
        lines.push('', '[About the user]');
        let used = 0;
        for (const m of userCore) {
          if (used + m.content.length > USER_CHAR_LIMIT) break;
          lines.push(`- ${m.content}`);
          used += m.content.length + 3;
        }
      }
      if (personaCore.length > 0) {
        lines.push('', `[Your memory as ${label}]`);
        let used = 0;
        for (const m of personaCore) {
          if (used + m.content.length > PERSONA_CHAR_LIMIT) break;
          lines.push(`- ${m.content}`);
          used += m.content.length + 3;
        }
      }
      if (episodes.length > 0) {
        lines.push('', '[Recent conversations]');
        for (const ep of episodes.slice(0, EPISODE_INJECT_LIMIT)) {
          lines.push(`- (${fmtShortDate(ep.updatedAt)}) ${ep.content}`);
        }
      }
      lines.push('=== END MEMORY ===');
      snapshot = lines.join('\n');
    }

    return {
      personaId: pid,
      memoryEnabled,
      shareUser: includeUser,
      userCharLimit: USER_CHAR_LIMIT,
      personaCharLimit: PERSONA_CHAR_LIMIT,
      userChars,
      personaChars,
      user: userItems,
      persona: personaCore,
      episodes,
      archive,
      snapshot,
    };
  }

  function executeTool(personaId, name, args = {}) {
    const pid = String(personaId || 'assistant');
    const t0 = Date.now();
    if (name === 'memory_save') {
      const targetScope = args.scope === 'user' ? USER_SCOPE : pid;
      const res = addMemory({
        scope: targetScope,
        kind: 'core',
        content: args.content,
        replaceMatch: args.replace_match || '',
      });
      return {
        ok: true,
        content: `${res.action === 'updated' ? 'Updated' : 'Saved'} ${args.scope === 'user' ? 'user' : 'persona'} memory: ${res.item.content}`,
        sources: [],
        durationMs: Date.now() - t0,
        error: null,
      };
    }
    if (name === 'memory_forget') {
      const sc = args.scope === 'user' ? USER_SCOPE : args.scope === 'all' ? 'all' : pid;
      const n = forgetMatching(sc, args.query);
      return {
        ok: true,
        content: n > 0 ? `Removed ${n} matching memor${n === 1 ? 'y' : 'ies'}.` : 'No matching memories found.',
        sources: [],
        durationMs: Date.now() - t0,
        error: null,
      };
    }
    if (name === 'memory_recall') {
      const hits = recall(pid, args.query, args.limit ?? 6);
      const text = hits.length
        ? hits.map((h) => `[${h.source}${h.date ? ` · ${h.date}` : ''}] ${h.content}`).join('\n')
        : 'No matching past memories found.';
      return { ok: true, content: text, sources: [], durationMs: Date.now() - t0, error: null };
    }
    return { ok: false, content: `Unknown memory tool: ${name}`, sources: [], durationMs: 0, error: 'Unknown tool' };
  }

  /**
   * Quiet post-call / post-chat consolidation ("sleep" pass).
   * Calls an OpenAI-compatible LLM (Thinker on :8000 if running, else provided endpoint) to extract
   * durable facts, inside jokes, and a crisp 1-2 sentence episode summary into SQLite.
   */
  async function consolidate({ personaId, personaName, messages, llmUrl, apiKey, model }) {
    const pid = String(personaId || 'assistant');
    const custom = getPersona(pid);
    if (custom && !custom.memoryEnabled) return { ok: true, skipped: 'memory disabled' };
    const transcript = (Array.isArray(messages) ? messages : [])
      .map((m) => {
        const who = m.role === 'user' ? 'User' : (personaName || custom?.name || 'Assistant');
        const txt = String(m.content || '').trim();
        const aud = (m.attachments || []).map((a) => a.transcript).filter(Boolean).join(' ').trim();
        const line = [aud, txt].filter(Boolean).join(' ').trim();
        return line ? `${who}: ${line}` : '';
      })
      .filter(Boolean)
      .slice(-30)
      .join('\n')
      .slice(0, 8000);

    if (transcript.length < 40) return { ok: true, skipped: 'too short' };

    const bundle = getMemoryBundle(pid, personaName);
    const existingList = [
      ...bundle.user.filter((m) => m.kind === 'core').map((m) => `[user] ${m.content}`),
      ...bundle.persona.map((m) => `[persona] ${m.content}`),
    ].join('\n');

    const prompt = [
      'You maintain persistent memory for a conversational persona. Given the conversation transcript below and existing memories, extract ONLY genuinely NEW durable details not already covered by existing memories. Do NOT repeat or rephrase facts already listed under Existing memories.',
      'Return STRICT JSON only (no markdown fences) with this exact shape:',
      '{"episode": "1-2 sentence summary of what this conversation was about", "user_facts": ["..."], "persona_memories": ["..."]}',
      'Use empty arrays if existing memories already cover the facts.',
      existingList ? `\nExisting memories (do NOT duplicate these):\n${existingList}` : '',
      `\nConversation transcript:\n${transcript}`,
    ].join('\n');

    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const r = await fetch(`${llmUrl.replace(/\/+$/, '')}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: 'You extract concise structured JSON memories. Output valid JSON only.' },
          { role: 'user', content: prompt },
        ],
        temperature: 0.2,
        max_tokens: 400,
        chat_template_kwargs: { enable_thinking: false },
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!r.ok) throw new Error(`Consolidation LLM HTTP ${r.status}`);
    const data = await r.json();
    let raw = String(data?.choices?.[0]?.message?.content ?? '').trim();
    raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return { ok: false, error: 'Non-JSON consolidation output' };
    const parsed = JSON.parse(match[0]);

    let added = 0;
    if (typeof parsed.episode === 'string' && parsed.episode.trim().length >= 12) {
      addMemory({ scope: pid, kind: 'episode', content: parsed.episode.trim() });
      added++;
    }
    if (Array.isArray(parsed.user_facts) && bundle.shareUser) {
      for (const f of parsed.user_facts.slice(0, 5)) {
        if (typeof f === 'string' && f.trim().length >= 6) {
          addMemory({ scope: USER_SCOPE, kind: 'core', content: f.trim() });
          added++;
        }
      }
    }
    if (Array.isArray(parsed.persona_memories)) {
      for (const f of parsed.persona_memories.slice(0, 6)) {
        if (typeof f === 'string' && f.trim().length >= 6) {
          addMemory({ scope: pid, kind: 'core', content: f.trim() });
          added++;
        }
      }
    }
    return { ok: true, added, episode: parsed.episode || '' };
  }

  return {
    listPersonas,
    getPersona,
    savePersona,
    deletePersona,
    addMemory,
    updateMemory,
    deleteMemory,
    forgetMatching,
    recall,
    getMemoryBundle,
    executeTool,
    consolidate,
    tools: MEMORY_TOOLS,
  };
}
