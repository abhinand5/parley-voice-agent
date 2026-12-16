// Conversation storage. The bridge keeps everything in SQLite (data/parley.db);
// IndexedDB is only read once to migrate chats saved by earlier versions.
import type { Conversation } from '../types';

async function j<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { ...init, headers: { 'content-type': 'application/json' } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.error?.message ?? `HTTP ${r.status}`);
  return body as T;
}

export const store = {
  list: () => j<{ conversations: Conversation[] }>('/api/conversations').then((r) => r.conversations),
  get: (id: string) => j<Conversation>(`/api/conversations/${encodeURIComponent(id)}`),
  put: (c: Conversation) => {
    const { loaded: _l, searchText: _s, messageCount: _m, ...rest } = c;
    return j(`/api/conversations/${encodeURIComponent(c.id)}`, { method: 'PUT', body: JSON.stringify(rest) });
  },
  remove: (id: string) => j(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clear: () => j('/api/conversations', { method: 'DELETE' }),
};

const MIGRATED_KEY = 'parley.migrated-to-sqlite';

function legacyAll(): Promise<Conversation[]> {
  return new Promise((resolve) => {
    const req = indexedDB.open('parley', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('conversations', { keyPath: 'id' });
    req.onerror = () => resolve([]);
    req.onsuccess = () => {
      try {
        const r = req.result.transaction('conversations', 'readonly').objectStore('conversations').getAll();
        r.onsuccess = () => { resolve(r.result as Conversation[]); req.result.close(); };
        r.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    };
  });
}

/** Push chats from this browser's old IndexedDB store to the server (once). */
export async function migrateLegacy(): Promise<number> {
  try {
    if (localStorage.getItem(MIGRATED_KEY)) return 0;
  } catch {
    return 0;
  }
  const all = (await legacyAll()).filter((c) => c.messages?.length);
  let imported = 0;
  if (all.length) {
    const r = await j<{ imported: number }>('/api/conversations/import', { method: 'POST', body: JSON.stringify({ conversations: all }) });
    imported = r.imported;
  }
  try { localStorage.setItem(MIGRATED_KEY, String(Date.now())); } catch { /* ignore */ }
  return imported;
}

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
