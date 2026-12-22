import { DatabaseSync } from 'node:sqlite';

// Writes are internal until an authenticated account workflow supplies the author.
export function openChat(path, onMessage = () => {}) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS match_chat (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id TEXT NOT NULL, subject TEXT NOT NULL, text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS match_chat_history ON match_chat(match_id, id);
  `);
  const columns=db.prepare('PRAGMA table_info(match_chat)').all().map(c=>c.name);
  if (!columns.includes('username')) db.exec('ALTER TABLE match_chat ADD COLUMN username TEXT');
  if (!columns.includes('submission_key')) db.exec('ALTER TABLE match_chat ADD COLUMN submission_key TEXT');
  if (!columns.includes('user_id')) db.exec('ALTER TABLE match_chat ADD COLUMN user_id TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS match_chat_submission ON match_chat(match_id, subject, submission_key)');
  const insert = db.prepare(`INSERT INTO match_chat(match_id, subject, text, created_at, username, submission_key, user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(match_id, subject, submission_key) DO NOTHING`);
  const read = db.prepare('SELECT id, match_id, subject, text, created_at, username FROM match_chat WHERE match_id = ? AND id > ? ORDER BY id LIMIT 100');
  const existing = db.prepare('SELECT id, match_id, subject, text, created_at, username FROM match_chat WHERE match_id = ? AND subject = ? AND submission_key = ?');
  return {
    // Metadata is supplied by the internal caller, never by a public posting route.
    append(matchId, subject, text, now = new Date(), {username=null, submissionKey=null, userId=null} = {}) {
      if (!matchId || !subject || typeof text !== 'string' || !text.trim() || text.length > 500) {
        throw new Error('Match, author and message are required');
      }
      const created_at = now.toISOString();
      const result = insert.run(matchId, subject, text.trim(), created_at, username, submissionKey, userId);
      if (!result.changes) return existing.get(matchId, subject, submissionKey);
      const message = { id:Number(result.lastInsertRowid), match_id:matchId, subject, username, text:text.trim(), created_at };
      onMessage(message);
      return message;
    },
    history(matchId, since = 0) {
      if (!Number.isSafeInteger(since) || since < 0) throw new Error('Invalid cursor');
      return read.all(matchId, since);
    },
    latest(matchId) {
      return db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM match_chat WHERE match_id = ?').get(matchId).id;
    },
    close() { db.close(); }
  };
}
