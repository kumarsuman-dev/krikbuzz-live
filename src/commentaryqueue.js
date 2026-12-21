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
