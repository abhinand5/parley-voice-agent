// Conversation storage in SQLite (Node's built-in node:sqlite — no dependencies).
import path from 'node:path';
import fs from 'node:fs';

// node:sqlite prints an ExperimentalWarning on load; it's stable enough for our use.
const origEmit = process.emitWarning;
process.emitWarning = function (w, ...rest) {
  if (String(w?.message ?? w).includes('SQLite')) return;
  return origEmit.call(process, w, ...rest);
};
const { DatabaseSync } = await import('node:sqlite');

const SEARCH_CAP = 20_000;

export function openDb(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'parley.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS conversations (
      id            TEXT PRIMARY KEY,
      title         TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      pinned        INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      search_text   TEXT NOT NULL DEFAULT '',
      messages      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conversations_updated ON conversations(updated_at DESC);
  `);
  // migrations for databases created by earlier versions
  const cols = new Set(db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name));
  if (!cols.has('persona')) db.exec('ALTER TABLE conversations ADD COLUMN persona TEXT');

  const q = {
    list: db.prepare('SELECT id, title, created_at, updated_at, pinned, message_count, search_text, persona FROM conversations ORDER BY updated_at DESC'),
    get: db.prepare('SELECT * FROM conversations WHERE id = ?'),
    updatedAt: db.prepare('SELECT updated_at FROM conversations WHERE id = ?'),
    upsert: db.prepare(`
      INSERT INTO conversations (id, title, created_at, updated_at, pinned, message_count, search_text, messages, persona)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title, updated_at = excluded.updated_at, pinned = excluded.pinned,
        message_count = excluded.message_count, search_text = excluded.search_text, messages = excluded.messages,
        persona = excluded.persona`),
    remove: db.prepare('DELETE FROM conversations WHERE id = ?'),
    clear: db.prepare('DELETE FROM conversations'),
  };

  const meta = (r) => ({
    id: r.id,
    title: r.title,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    pinned: !!r.pinned,
    messageCount: r.message_count,
    searchText: r.search_text,
    persona: r.persona ? JSON.parse(r.persona) : undefined,
  });

  function put(c) {
    if (!c || typeof c.id !== 'string' || !Array.isArray(c.messages)) throw Object.assign(new Error('Invalid conversation'), { status: 400 });
    const messages = c.messages.map((m) => ({ ...m, pending: undefined }));
    const search = messages.map((m) => m.content ?? '').join('\n').slice(0, SEARCH_CAP);
    q.upsert.run(
      c.id, String(c.title ?? 'New chat'), Number(c.createdAt) || Date.now(), Number(c.updatedAt) || Date.now(),
      c.pinned ? 1 : 0, messages.length, search, JSON.stringify(messages),
      c.persona && typeof c.persona.id === 'string' ? JSON.stringify(c.persona) : null,
    );
  }

  return {
    list: () => q.list.all().map(meta),
    get(id) {
      const r = q.get.get(id);
      return r ? { ...meta(r), messages: JSON.parse(r.messages) } : null;
    },
    put,
    /** Bulk import that never overwrites a newer copy (used to migrate browser storage). */
    importMany(convs) {
      let imported = 0;
      db.exec('BEGIN');
      try {
        for (const c of convs) {
          const cur = q.updatedAt.get(c.id);
          if (cur && cur.updated_at >= (Number(c.updatedAt) || 0)) continue;
          put(c);
          imported++;
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return imported;
    },
    remove: (id) => q.remove.run(id),
    clear: () => q.clear.run(),
    raw: db,
    close: () => db.close(),
  };
}
