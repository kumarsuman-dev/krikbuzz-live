import { getTursoRow, getTursoRows, withTursoWriteTransaction } from './turso/client.js';

// Shared SQLite outbox. Delivery writes and job creation use the same transaction.
export function initializeCommentaryQueue(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ball_commentary (
    match_id TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL,
    source TEXT NOT NULL, PRIMARY KEY(match_id, seq)
  );
  CREATE TABLE IF NOT EXISTS commentary_backoff (
    id INTEGER PRIMARY KEY CHECK(id = 1), until_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS innings_summary_jobs (
    fixture_id TEXT NOT NULL, innings TEXT NOT NULL, payload TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(fixture_id, innings)
  );
  CREATE TABLE IF NOT EXISTS innings_summary_results (
    fixture_id TEXT NOT NULL, innings TEXT NOT NULL, payload TEXT NOT NULL,
    result TEXT NOT NULL, PRIMARY KEY(fixture_id, innings)
  );
  CREATE TABLE IF NOT EXISTS commentary_jobs (
    match_id TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, attempts INTEGER NOT NULL DEFAULT 0,
    available_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(match_id, seq)
  )`);
  const columns=db.prepare('PRAGMA table_info(commentary_jobs)').all().map(c=>c.name);
  if (!columns.includes('attempts')) db.exec('ALTER TABLE commentary_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
  if (!columns.includes('available_at')) db.exec('ALTER TABLE commentary_jobs ADD COLUMN available_at INTEGER NOT NULL DEFAULT 0');
}

export function enqueueCommentary(db, matchId, seq, ball) {
  db.prepare(`INSERT INTO commentary_jobs(match_id, seq, payload)
    SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ball_commentary WHERE match_id = ? AND seq = ?)
    ON CONFLICT(match_id, seq) DO UPDATE SET payload = excluded.payload,
    version = commentary_jobs.version + 1, attempts = 0, available_at = 0
    WHERE commentary_jobs.payload != excluded.payload`)
    .run(matchId, seq, JSON.stringify(ball), matchId, seq);
}

/** Enqueue demo commentary through the caller's Turso transaction. */
export async function enqueueTursoCommentary(tx, matchId, seq, ball) {
  return tx.execute(`INSERT INTO commentary_jobs(match_id, seq, payload)
    SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ball_commentary WHERE match_id = ? AND seq = ?)
    ON CONFLICT(match_id, seq) DO UPDATE SET payload = excluded.payload,
    version = commentary_jobs.version + 1, attempts = 0, available_at = 0
    WHERE commentary_jobs.payload != excluded.payload`,
  [matchId, seq, JSON.stringify(ball), matchId, seq]);
}

/** Async durable queue for demo commentary stored alongside the Turso match. */
export function createTursoCommentaryQueue(client) {
  return {
    async queueCommentary(matchId, seq, ball) {
      return withTursoWriteTransaction(client, tx => enqueueTursoCommentary(tx, matchId, seq, ball));
    },
    async nextCommentaryJob() {
      const row = await getTursoRow(client, `SELECT match_id, seq, payload, version, attempts
        FROM commentary_jobs WHERE available_at <= ? ORDER BY seq, match_id LIMIT 1`, [Date.now()]);
      return row ? { id: row.match_id, seq: Number(row.seq), version: Number(row.version),
        attempts: Number(row.attempts), ball: JSON.parse(row.payload), queue: 'demo' } : null;
    },
    async nextCommentaryTime() {
      const row = await getTursoRow(client, `SELECT MIN(available_at) AS time FROM (
        SELECT available_at FROM commentary_jobs UNION ALL SELECT available_at FROM innings_summary_jobs
      )`);
      return row?.time == null ? null : Number(row.time);
    },
    async commentaryCooldown() {
      const row = await getTursoRow(client, 'SELECT until_ms FROM commentary_backoff WHERE id = 1');
      return row ? Number(row.until_ms) : 0;
    },
    async setCommentaryCooldown(until) {
      await client.execute(`INSERT INTO commentary_backoff(id, until_ms) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET until_ms = MAX(commentary_backoff.until_ms, excluded.until_ms)`, [until]);
    },
    async deferCommentaryJob(job, text, availableAt) {
      return withTursoWriteTransaction(client, async tx => {
        const updated = await tx.write(`UPDATE commentary_jobs SET attempts = attempts + 1, available_at = ?
          WHERE match_id = ? AND seq = ? AND version = ?`, [availableAt, job.id, job.seq, job.version]);
        if (updated.rowsAffected) {
          await tx.execute(`INSERT OR REPLACE INTO ball_commentary(match_id, seq, text, source)
            VALUES (?, ?, ?, 'factual')`, [job.id, job.seq, text]);
        }
        return Boolean(updated.rowsAffected);
      });
    },
    async completeCommentaryJob(job, text, source) {
      return withTursoWriteTransaction(client, async tx => {
        const removed = await tx.write(`DELETE FROM commentary_jobs
          WHERE match_id = ? AND seq = ? AND version = ?`, [job.id, job.seq, job.version]);
        if (removed.rowsAffected) {
          await tx.execute(`INSERT OR REPLACE INTO ball_commentary(match_id, seq, text, source)
            VALUES (?, ?, ?, ?)`, [job.id, job.seq, text, source]);
        }
        return Boolean(removed.rowsAffected);
      });
    },
    async recentMatchCommentary(matchId, limit = 20) {
      const rows = await getTursoRows(client, `SELECT seq, text, source FROM ball_commentary
        WHERE match_id = ? ORDER BY seq DESC LIMIT ?`, [matchId, limit]);
      return rows.map(row => ({ seq: Number(row.seq), text: row.text, source: row.source }));
    }
  };
}
