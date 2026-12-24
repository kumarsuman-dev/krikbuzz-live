import { DatabaseSync } from 'node:sqlite';
import { predictionPoints } from './cricket.js';
import { providerInternalMatchId } from './provider-state.js';

export function openPredictions(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS fan_predictions (
      subject TEXT NOT NULL, fixture_id TEXT NOT NULL, kind TEXT NOT NULL,
      innings INTEGER NOT NULL, value TEXT NOT NULL, deadline TEXT NOT NULL,
      created_at TEXT NOT NULL, settled_at TEXT, points INTEGER,
      PRIMARY KEY(subject, fixture_id, kind, innings)
    );
    CREATE TABLE IF NOT EXISTS over_predictions (
      subject TEXT NOT NULL, match_id TEXT NOT NULL, innings INTEGER NOT NULL,
      over_number INTEGER NOT NULL, bucket TEXT NOT NULL, points INTEGER, settled_at TEXT,
      PRIMARY KEY(subject, match_id, innings, over_number)
    );
    CREATE INDEX IF NOT EXISTS fan_prediction_settlement ON fan_predictions(fixture_id, settled_at);
    CREATE INDEX IF NOT EXISTS fan_prediction_rank ON fan_predictions(settled_at, subject);
  `);
  if (!db.prepare('PRAGMA table_info(over_predictions)').all().some(c=>c.name==='created_seq')) {
    db.exec('ALTER TABLE over_predictions ADD COLUMN created_seq INTEGER NOT NULL DEFAULT 0');
  }
  if (!db.prepare('PRAGMA table_info(over_predictions)').all().some(c=>c.name==='user_id')) {
    db.exec('ALTER TABLE over_predictions ADD COLUMN user_id TEXT');
  }
  if (!db.prepare('PRAGMA table_info(fan_predictions)').all().some(c=>c.name==='user_id')) {
    db.exec('ALTER TABLE fan_predictions ADD COLUMN user_id TEXT');
  }
  const insert = db.prepare(
    'INSERT INTO fan_predictions (subject, fixture_id, kind, innings, value, deadline, created_at, settled_at, points, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)'
  );
  const history = db.prepare('SELECT * FROM fan_predictions WHERE subject = ? ORDER BY created_at DESC');
  const pending = db.prepare('SELECT DISTINCT fixture_id FROM fan_predictions WHERE settled_at IS NULL');
  const rows = db.prepare('SELECT * FROM fan_predictions WHERE fixture_id = ? AND settled_at IS NULL');
  const settle = db.prepare('UPDATE fan_predictions SET points = ?, settled_at = ? WHERE subject = ? AND fixture_id = ? AND kind = ? AND innings = ? AND settled_at IS NULL');
  const tableExists = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  return {
    matchExists(matchId) {
      if (typeof matchId !== 'string' || !matchId.trim()) return false;
      const providerId = providerInternalMatchId(matchId);
      if (providerId) return Boolean(db.prepare('SELECT 1 FROM match_state WHERE id = ?').get(providerId) ||
        (tableExists('provider_snapshots') && db.prepare('SELECT 1 FROM provider_snapshots WHERE fixture_id = ?').get(matchId)));
      return Boolean(db.prepare('SELECT 1 FROM match_state WHERE id = ?').get(matchId));
    },
    // The caller supplies the account subject and current persisted match state.
    createOver(subject, match, {innings, over, bucket}, { userId = null } = {}) {
      if (typeof subject !== 'string' || !subject.trim() || !match?.score ||
          !Number.isSafeInteger(match.seq) || !Number.isInteger(innings) || innings < 1 || innings > 2 ||
          !Number.isInteger(over) || over < 0 || over >= 20 ||
          !['0-5','6-10','11+'].includes(bucket)) throw new Error('Invalid over prediction');
      const currentOver = Math.floor(match.score.legalBalls / 6);
      if (innings !== match.innings || over < currentOver || over > currentOver + 1 ||
          (over === currentOver && match.score.legalBalls % 6 !== 0) ||
          (over === currentOver && match.overRuns > 0)) throw new Error('Over locked');
      db.prepare(`INSERT INTO over_predictions
        (subject, match_id, innings, over_number, bucket, created_seq, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(subject, match.id, innings, over, bucket, match.seq, userId);
    },
    submitOver(matchId, subject, prediction, options = {}) {
      if (typeof matchId !== 'string' || !matchId.trim()) throw new Error('Match unavailable');
      // Read the current state and insert under the same SQLite write transaction.
      db.exec('BEGIN IMMEDIATE');
      try {
        const providerId = providerInternalMatchId(matchId);
        const providerRow = providerId ? db.prepare('SELECT state FROM match_state WHERE id = ?').get(providerId) : null;
        if (providerRow) {
          const state = JSON.parse(providerRow.state);
          if (!state.available || state.stale || !state.sourceComplete) throw new Error('Provider match state is incomplete or stale');
          throw new Error('Provider prediction locking unavailable');
        }
        if (providerId && tableExists('provider_snapshots') && db.prepare('SELECT 1 FROM provider_snapshots WHERE fixture_id = ?').get(matchId))
          throw new Error('Provider match state is incomplete or stale');
        if (providerId) throw new Error('Match unavailable');
        const row = db.prepare('SELECT state FROM match_state WHERE id = ?').get(matchId);
        if (!row) throw new Error('Match unavailable');
        const match = JSON.parse(row.state);
        if (match.id !== matchId) throw new Error('Match unavailable');
        this.createOver(subject, match, prediction, options);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    submitDemoOver(subject, prediction, options = {}) {
      return this.submitOver('demo', subject, prediction, options);
    },
    scoreOver(matchId, innings, over, runs, createdSeq = null) {
      const pending = db.prepare('SELECT subject, bucket FROM over_predictions WHERE match_id = ? AND innings = ? AND over_number = ? AND settled_at IS NULL AND (? IS NULL OR created_seq = ?)');
      const update = db.prepare('UPDATE over_predictions SET points = ?, settled_at = ? WHERE subject = ? AND match_id = ? AND innings = ? AND over_number = ? AND settled_at IS NULL');
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of pending.all(matchId, innings, over, createdSeq, createdSeq)) {
          update.run(predictionPoints(row.bucket, runs), new Date().toISOString(), row.subject, matchId, innings, over);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    recoverDemo(store) {
      // Replay completed overs after a crash between delivery and settlement.
      const pending = db.prepare(`SELECT DISTINCT innings, over_number, created_seq
        FROM over_predictions WHERE match_id = 'demo' AND settled_at IS NULL`).all();
      for (const row of pending) {
        const runs = store.completedOver('demo', row.innings, row.over_number, row.created_seq);
        if (runs != null) this.scoreOver('demo', row.innings, row.over_number, runs, row.created_seq);
        else if (store.inningsEnded('demo', row.innings, row.created_seq)) {
          db.prepare(`UPDATE over_predictions SET settled_at = ? WHERE match_id = 'demo'
            AND innings = ? AND over_number = ? AND created_seq = ? AND settled_at IS NULL`)
            .run(new Date().toISOString(), row.innings, row.over_number, row.created_seq);
        }
      }
    },
    recoverProvider(archive, fixtureId = null, changes = []) {
      const matchClause = fixtureId == null ? "match_id != 'demo'" : 'match_id = ?';
      const params = fixtureId == null ? [] : [String(fixtureId)];
      const pending = db.prepare(`SELECT DISTINCT match_id, innings, over_number FROM over_predictions
        WHERE ${matchClause} AND settled_at IS NULL`).all(...params);
      const settled = fixtureId == null ? [] : db.prepare(`SELECT DISTINCT match_id, innings, over_number FROM over_predictions
        WHERE match_id = ? AND settled_at IS NOT NULL`).all(String(fixtureId));
      const keys = new Map([...pending, ...settled].map(row => [`${row.match_id}/${row.innings}/${row.over_number}`, row]));
      let changed = 0;
      for (const row of keys.values()) {
        const runs = archive.completedOver(row.match_id, Number(row.innings), Number(row.over_number));
        if (runs == null) continue;
        db.exec('BEGIN IMMEDIATE');
        try {
          const predictions = db.prepare(`SELECT subject, bucket, points, settled_at FROM over_predictions
            WHERE match_id = ? AND innings = ? AND over_number = ?`).all(row.match_id, row.innings, row.over_number);
          const now = new Date().toISOString();
          for (const prediction of predictions) {
            const points = predictionPoints(prediction.bucket, runs);
            if (prediction.points === points && prediction.settled_at) continue;
            if (prediction.settled_at) db.prepare(`UPDATE over_predictions SET points = ?
              WHERE subject = ? AND match_id = ? AND innings = ? AND over_number = ?`)
              .run(points, prediction.subject, row.match_id, row.innings, row.over_number);
            else db.prepare(`UPDATE over_predictions SET points = ?, settled_at = ?
              WHERE subject = ? AND match_id = ? AND innings = ? AND over_number = ? AND settled_at IS NULL`)
              .run(points, now, prediction.subject, row.match_id, row.innings, row.over_number);
            changed++;
          }
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      }
      return changed;
    },
    overHistory(subject) {
      return db.prepare('SELECT * FROM over_predictions WHERE subject = ? ORDER BY match_id, innings, over_number').all(subject);
    },
    overOverview(match) {
      const rows = db.prepare(`SELECT innings, over_number AS over, bucket, COUNT(*) AS predictions,
        SUM(CASE WHEN points IS NOT NULL THEN 1 ELSE 0 END) AS settled,
        SUM(CASE WHEN settled_at IS NOT NULL AND points IS NULL THEN 1 ELSE 0 END) AS voided
        FROM over_predictions WHERE match_id = ?
        GROUP BY innings, over_number, bucket ORDER BY innings, over_number, bucket`).all(match.id);
      const over = Math.floor(match.score.legalBalls / 6);
      const next = over + 1 < 20 ? over + 1 : null;
      const currentLocked = match.score.legalBalls % 6 !== 0 || match.overRuns > 0;
      return { innings:match.innings, currentOver:over, currentLocked, nextOver:next,
        buckets:['0-5','6-10','11+'], rows };
    },
    // Caller supplies the verified account subject and provider fixture.
    create(subject, fixture, prediction, now = new Date(), { userId = null } = {}) {
      const { kind, value, innings = 0 } = prediction;
      const deadline = Date.parse(fixture.startsAt);
      if (!subject || !Number.isFinite(deadline) || fixture.status !== 'upcoming' || now.getTime() >= deadline) throw new Error('Predictions are closed');
      if (kind === 'winner') {
        if (innings !== 0 || !fixture.teams.some(t => t.id != null && String(t.id) === String(value))) throw new Error('Invalid winner');
      } else if (kind === 'innings') {
        if (!Number.isInteger(innings) || innings < 1 || innings > 4 || !Number.isInteger(value) || value < 0 || value > 2000) throw new Error('Invalid innings prediction');
      } else throw new Error('Invalid prediction kind');
      insert.run(subject, fixture.id, kind, innings, String(value), new Date(deadline).toISOString(), now.toISOString(), userId);
    },
    history(subject) { return history.all(subject); },
    pendingFixtures() { return pending.all().map(r => r.fixture_id); },
    evaluate(fixture, now = new Date()) {
      if (fixture.status !== 'completed') return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of rows.all(fixture.id)) {
          let points;
          if (row.kind === 'winner' && fixture.winnerId != null) points = row.value === String(fixture.winnerId) ? 10 : 0;
          if (row.kind === 'innings') {
            const score = fixture.innings.find(i => Number(i.number) === row.innings)?.runs;
            if (Number.isFinite(score)) {
              const delta = Math.abs(Number(row.value) - score);
              points = delta === 0 ? 10 : delta <= 10 ? 5 : 0;
            }
          }
          if (points !== undefined) settle.run(points, now.toISOString(), row.subject, row.fixture_id, row.kind, row.innings);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    leaderboard(period = 'overall', now = new Date()) {
      const start = new Date(now);
      start.setUTCHours(0, 0, 0, 0);
      if (period === 'weekly') start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
      else if (period !== 'daily' && period !== 'overall') throw new Error('Invalid period');
      const since = period === 'overall' ? '' : start.toISOString();
      const hasUsersTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get()
      );
      const query = hasUsersTable
        ? `SELECT t.subject, MAX(u.name) AS display_name, SUM(t.points) AS points, COUNT(*) AS evaluated,
             SUM(CASE WHEN t.points = 10 THEN 1 ELSE 0 END) AS correct
           FROM (
             SELECT subject, user_id, points, settled_at FROM fan_predictions
             UNION ALL SELECT subject, user_id, points, settled_at FROM over_predictions
           ) t
           LEFT JOIN users u ON u.id = t.user_id
           WHERE t.points IS NOT NULL AND t.settled_at IS NOT NULL AND t.settled_at >= ?
           GROUP BY t.subject ORDER BY points DESC, correct DESC, t.subject ASC`
        : `SELECT subject, NULL AS display_name, SUM(points) AS points, COUNT(*) AS evaluated,
             SUM(CASE WHEN points = 10 THEN 1 ELSE 0 END) AS correct
           FROM (
             SELECT subject, points, settled_at FROM fan_predictions
             UNION ALL SELECT subject, points, settled_at FROM over_predictions
           ) WHERE points IS NOT NULL AND settled_at IS NOT NULL AND settled_at >= ?
           GROUP BY subject ORDER BY points DESC, correct DESC, subject ASC`;
      return db.prepare(query).all(since)
        .map((row, i, rows) => {
          const previous=rows[i-1];
          const rank=previous && previous.points===row.points && previous.correct===row.correct
            ? previous.rank : i+1;
          const result={
            subject: row.subject,
            displayName: row.display_name || row.subject,
            points: row.points,
            evaluated: row.evaluated,
            correct: row.correct,
            rank,
            accuracy: row.correct / row.evaluated
          };
          rows[i]=result;
          return result;
        });
    },
    leaderboardForMatch(matchId, period = 'overall', now = new Date()) {
      if (typeof matchId !== 'string' || !matchId) throw new Error('Invalid match');
      const start = new Date(now); start.setUTCHours(0, 0, 0, 0);
      if (period === 'weekly') start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
      else if (period !== 'daily' && period !== 'overall') throw new Error('Invalid period');
      const since = period === 'overall' ? '' : start.toISOString();
      const hasUsersTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get());
      const query = hasUsersTable
        ? `SELECT t.subject, MAX(u.name) AS display_name, SUM(t.points) AS points, COUNT(*) AS evaluated,
             SUM(CASE WHEN t.points = 10 THEN 1 ELSE 0 END) AS correct
           FROM (
             SELECT subject, user_id, points, settled_at FROM fan_predictions WHERE fixture_id = ?
             UNION ALL SELECT subject, user_id, points, settled_at FROM over_predictions WHERE match_id = ?
           ) t LEFT JOIN users u ON u.id = t.user_id
           WHERE t.points IS NOT NULL AND t.settled_at IS NOT NULL AND t.settled_at >= ?
           GROUP BY t.subject ORDER BY points DESC, correct DESC, t.subject ASC`
        : `SELECT subject, NULL AS display_name, SUM(points) AS points, COUNT(*) AS evaluated,
             SUM(CASE WHEN points = 10 THEN 1 ELSE 0 END) AS correct
           FROM (
             SELECT subject, points, settled_at FROM fan_predictions WHERE fixture_id = ?
             UNION ALL SELECT subject, points, settled_at FROM over_predictions WHERE match_id = ?
           ) WHERE points IS NOT NULL AND settled_at IS NOT NULL AND settled_at >= ?
           GROUP BY subject ORDER BY points DESC, correct DESC, subject ASC`;
      return db.prepare(query).all(matchId, matchId, since).map((row, i, rows) => {
        const previous = rows[i - 1];
        const rank = previous && previous.points === row.points && previous.correct === row.correct ? previous.rank : i + 1;
        const result = { subject: row.subject, displayName: row.display_name || row.subject, points: row.points,
          evaluated: row.evaluated, correct: row.correct, rank, accuracy: row.correct / row.evaluated };
        rows[i] = result;
        return result;
      });
    },
    close() { db.close(); }
  };
}
