import { getTursoClient, getTursoRows, withTursoWriteTransaction } from './client.js';
import { migrateTurso } from './migrate.js';

/** Async chat adapter; persistence commits before the callback can publish a message. */
export async function openTursoChat({ client: injectedClient, env = process.env, onMessage = () => {} } = {}) {
  const client = injectedClient ?? getTursoClient({ env });
  await migrateTurso(client);

  return {
    backend: 'turso',
    async append(matchId, subject, text, now = new Date(), { username = null, submissionKey = null, userId = null } = {}) {
      if (!matchId || !subject || typeof text !== 'string' || !text.trim() || text.length > 500) {
        throw new Error('Match, author and message are required');
      }
      let message;
      let inserted = false;
      await withTursoWriteTransaction(client, async tx => {
        const result = await tx.write(`INSERT INTO match_chat(match_id, subject, text, created_at, username, submission_key, user_id)
          VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(match_id, subject, submission_key) DO NOTHING`,
        [matchId, subject, text.trim(), now.toISOString(), username, submissionKey, userId]);
        if (result.rowsAffected) {
          const id = result.lastInsertRowid;
          if (!Number.isSafeInteger(id) || id < 1) throw new Error('Chat message ID allocation failed');
          message = { id, match_id: matchId, subject, username, text: text.trim(), created_at: now.toISOString() };
          inserted = true;
          return;
        }
        if (!submissionKey) throw new Error('Chat message insertion did not create a row');
        message = await tx.get(`SELECT id, match_id, subject, text, created_at, username FROM match_chat
          WHERE match_id = ? AND subject = ? AND submission_key = ?`, [matchId, subject, submissionKey]);
        if (!message) throw new Error('Idempotent chat message could not be read');
        message.id = Number(message.id);
      });
      if (inserted) {
        // Persistence is already committed. A transient hub failure must not turn
        // a stored message into an apparent failed write or trigger a duplicate retry.
        try { await onMessage(message); } catch {}
      }
      return message;
    },
    async history(matchId, since = 0) {
      if (!Number.isSafeInteger(since) || since < 0) throw new Error('Invalid cursor');
      return getTursoRows(client, `SELECT id, match_id, subject, text, created_at, username
        FROM match_chat WHERE match_id = ? AND id > ? ORDER BY id LIMIT 100`, [matchId, since]);
    },
    async latest(matchId) {
      const [row] = await getTursoRows(client, 'SELECT COALESCE(MAX(id), 0) AS id FROM match_chat WHERE match_id = ?', [matchId]);
      return Number(row?.id ?? 0);
    },
    async close() { /* The application owns the shared client. */ }
  };
}

