import { predictionPoints } from '../cricket.js';
import { getTursoRows, withTursoWriteTransaction } from './client.js';
import { providerInternalMatchId } from '../provider-state.js';

const buckets = ['0-5', '6-10', '11+'];
function checkOver(match, innings, over, bucket) {
  if (!match?.score || !Number.isSafeInteger(match.seq) || !Number.isInteger(innings) || innings < 1 || innings > 2 ||
      !Number.isInteger(over) || over < 0 || over >= 20 || !buckets.includes(bucket)) throw new Error('Invalid over prediction');
  const current = Math.floor(match.score.legalBalls / 6);
  if (innings !== match.innings || over < current || over > current + 1 ||
      (over === current && (match.score.legalBalls % 6 !== 0 || match.overRuns > 0))) throw new Error('Over locked');
}
function rankRows(rows) {
  const ranked = [];
  for (const [i, row] of rows.entries()) {
    const previous = ranked.at(-1);
    ranked.push({ subject: row.subject, displayName: row.display_name || row.subject, points: Number(row.points),
      evaluated: Number(row.evaluated), correct: Number(row.correct),
      rank: previous && Number(previous.points) === Number(row.points) && Number(previous.correct) === Number(row.correct) ? previous.rank : i + 1,
      accuracy: Number(row.correct) / Number(row.evaluated) });
  }
  return ranked;
}

/** Async Turso prediction adapter; user IDs must come from verified server auth context. */
export function createTursoPredictions(client, store) {
  async function leaderboard(period = 'overall', now = new Date(), matchId = null) {
    const start = new Date(now); start.setUTCHours(0, 0, 0, 0);
    if (period === 'weekly') start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
    else if (period !== 'daily' && period !== 'overall') throw new Error('Invalid period');
    const since = period === 'overall' ? '' : start.toISOString();
    const statement = matchId == null
      ? `SELECT t.subject, MAX(u.name) AS display_name, SUM(t.points) AS points, COUNT(*) AS evaluated,
          SUM(CASE WHEN t.points = 10 THEN 1 ELSE 0 END) AS correct FROM (
          SELECT subject, user_id, points, settled_at FROM fan_predictions
          UNION ALL SELECT subject, user_id, points, settled_at FROM over_predictions
        ) t LEFT JOIN users u ON u.id = t.user_id WHERE t.points IS NOT NULL AND t.settled_at IS NOT NULL AND t.settled_at >= ?
        GROUP BY t.subject ORDER BY points DESC, correct DESC, t.subject ASC`
      : `SELECT t.subject, MAX(u.name) AS display_name, SUM(t.points) AS points, COUNT(*) AS evaluated,
          SUM(CASE WHEN t.points = 10 THEN 1 ELSE 0 END) AS correct FROM (
          SELECT subject, user_id, points, settled_at FROM fan_predictions WHERE fixture_id = ?
          UNION ALL SELECT subject, user_id, points, settled_at FROM over_predictions WHERE match_id = ?
        ) t LEFT JOIN users u ON u.id = t.user_id WHERE t.points IS NOT NULL AND t.settled_at IS NOT NULL AND t.settled_at >= ?
        GROUP BY t.subject ORDER BY points DESC, correct DESC, t.subject ASC`;
    return rankRows(await getTursoRows(client, statement, matchId == null ? [since] : [matchId, matchId, since]));
  }
  return {
    backend: 'turso',
    async matchExists(matchId) {
      if (typeof matchId !== 'string' || !matchId.trim()) return false;
      const providerId = providerInternalMatchId(matchId);
      if (providerId) {
        if ((await getTursoRows(client, 'SELECT 1 AS available FROM match_state WHERE id = ?', [providerId])).length) return true;
        return Boolean((await getTursoRows(client, 'SELECT 1 AS available FROM provider_snapshots WHERE fixture_id = ?', [matchId])).length);
      }
      const rows = await getTursoRows(client, 'SELECT 1 AS available FROM match_state WHERE id = ?', [matchId]);
      if (rows.length) return true;
      return false;
    },
    async submitOver(matchId, subject, prediction, { userId = null } = {}) {
      if (typeof matchId !== 'string' || !matchId.trim()) throw new Error('Match unavailable');
      if (typeof subject !== 'string' || !subject.trim()) throw new Error('Invalid over prediction');
      try {
        await withTursoWriteTransaction(client, async tx => {
          const providerId = providerInternalMatchId(matchId);
          const providerRow = providerId ? await tx.get('SELECT state FROM match_state WHERE id = ?', [providerId]) : null;
          if (providerRow) {
            const state = JSON.parse(providerRow.state);
            if (!state.available || state.stale || !state.sourceComplete) throw new Error('Provider match state is incomplete or stale');
            throw new Error('Provider prediction locking unavailable');
          }
          if (providerId && await tx.get('SELECT 1 AS available FROM provider_snapshots WHERE fixture_id = ?', [matchId]))
            throw new Error('Provider match state is incomplete or stale');
          if (providerId) throw new Error('Match unavailable');
          const row = await tx.get('SELECT state FROM match_state WHERE id = ?', [matchId]);
          if (!row) throw new Error('Match unavailable');
          const match = JSON.parse(row.state);
          if (match.id !== matchId) throw new Error('Match unavailable');
          checkOver(match, prediction?.innings, prediction?.over, prediction?.bucket);
          await tx.execute(`INSERT INTO over_predictions(subject, match_id, innings, over_number, bucket, created_seq, user_id)
            VALUES (?, ?, ?, ?, ?, ?, ?)`, [subject, matchId, prediction.innings, prediction.over, prediction.bucket, match.seq, userId]);
        });
      } catch (error) {
        if (/UNIQUE constraint failed: over_predictions\.(subject|match_id)/i.test(String(error?.message ?? '')) || /CONSTRAINT.*(UNIQUE|PRIMARYKEY)/i.test(String(error?.code ?? '')))
          throw new Error('Prediction already submitted for this over', { cause: error });
        throw error;
      }
    },
    async recoverProvider(archive, fixtureId = null, changes = []) {
      const pendingQuery = fixtureId == null
        ? "SELECT DISTINCT match_id, innings, over_number FROM over_predictions WHERE match_id != 'demo' AND settled_at IS NULL"
        : 'SELECT DISTINCT match_id, innings, over_number FROM over_predictions WHERE match_id = ? AND settled_at IS NULL';
      const pending = await getTursoRows(client, pendingQuery, fixtureId == null ? [] : [String(fixtureId)]);
      const settled = fixtureId == null ? [] : (await getTursoRows(client, `SELECT DISTINCT match_id, innings, over_number
        FROM over_predictions WHERE match_id = ? AND settled_at IS NOT NULL`, [String(fixtureId)]));
      const unique = new Map([...pending, ...settled].map(row => [`${row.match_id}/${row.innings}/${row.over_number}`, row]));
      let changed = 0;
      for (const row of unique.values()) {
        const runs = await archive.completedOver(row.match_id, Number(row.innings), Number(row.over_number));
        if (runs == null) continue;
        changed += await withTursoWriteTransaction(client, async tx => {
          const predictions = await tx.all(`SELECT subject, bucket, points, settled_at FROM over_predictions
            WHERE match_id = ? AND innings = ? AND over_number = ?`, [row.match_id, row.innings, row.over_number]);
          const now = new Date().toISOString();
          let count = 0;
          for (const prediction of predictions) {
            const points = predictionPoints(prediction.bucket, runs);
            if (Number(prediction.points) === points && prediction.settled_at) continue;
            const result = prediction.settled_at
              ? await tx.write(`UPDATE over_predictions SET points = ? WHERE subject = ? AND match_id = ? AND innings = ? AND over_number = ?`,
                [points, prediction.subject, row.match_id, row.innings, row.over_number])
              : await tx.write(`UPDATE over_predictions SET points = ?, settled_at = ? WHERE subject = ? AND match_id = ? AND innings = ? AND over_number = ? AND settled_at IS NULL`,
                [points, now, prediction.subject, row.match_id, row.innings, row.over_number]);
            count += Number(result.rowsAffected);
          }
          return count;
        });
      }
      return changed;
    },
    async submitDemoOver(subject, prediction, options = {}) {
      return this.submitOver('demo', subject, prediction, options);
    },
    async scoreOver(matchId, innings, over, runs, createdSeq = null) {
      return withTursoWriteTransaction(client, async tx => {
        const rows = await tx.all(`SELECT subject, bucket, created_seq FROM over_predictions
          WHERE match_id = ? AND innings = ? AND over_number = ? AND settled_at IS NULL
          AND (? IS NULL OR created_seq = ?)`, [matchId, innings, over, createdSeq, createdSeq]);
        const settledAt = new Date().toISOString();
        let count = 0;
        for (const row of rows) {
          const result = await tx.write(`UPDATE over_predictions SET points = ?, settled_at = ?
            WHERE subject = ? AND match_id = ? AND innings = ? AND over_number = ? AND settled_at IS NULL`,
          [predictionPoints(row.bucket, runs), settledAt, row.subject, matchId, innings, over]);
          count += Number(result.rowsAffected);
        }
        return count;
      });
    },
    async recoverDemo() {
      const rows = await getTursoRows(client, `SELECT DISTINCT innings, over_number, created_seq FROM over_predictions
        WHERE match_id = 'demo' AND settled_at IS NULL`);
      for (const row of rows) {
        const runs = store.completedOver('demo', Number(row.innings), Number(row.over_number), Number(row.created_seq));
        if (runs != null) await this.scoreOver('demo', Number(row.innings), Number(row.over_number), runs, Number(row.created_seq));
        else if (store.inningsEnded('demo', Number(row.innings), Number(row.created_seq))) {
          await client.execute(`UPDATE over_predictions SET settled_at = ? WHERE match_id = 'demo'
            AND innings = ? AND over_number = ? AND created_seq = ? AND settled_at IS NULL`,
          [new Date().toISOString(), row.innings, row.over_number, row.created_seq]);
        }
      }
    },
    async overHistory(subject) { return getTursoRows(client, 'SELECT * FROM over_predictions WHERE subject = ? ORDER BY match_id, innings, over_number', [subject]); },
    async history(subject) { return getTursoRows(client, 'SELECT * FROM fan_predictions WHERE subject = ? ORDER BY created_at DESC', [subject]); },
    async overOverview(match) {
      const rows = await getTursoRows(client, `SELECT innings, over_number AS over, bucket, COUNT(*) AS predictions,
        SUM(CASE WHEN points IS NOT NULL THEN 1 ELSE 0 END) AS settled,
        SUM(CASE WHEN settled_at IS NOT NULL AND points IS NULL THEN 1 ELSE 0 END) AS voided
        FROM over_predictions WHERE match_id = ? GROUP BY innings, over_number, bucket ORDER BY innings, over_number, bucket`, [match.id]);
      const over = Math.floor(match.score.legalBalls / 6);
      return { innings: match.innings, currentOver: over,
        currentLocked: match.score.legalBalls % 6 !== 0 || match.overRuns > 0,
        nextOver: over + 1 < 20 ? over + 1 : null, buckets, rows };
    },
    async leaderboard(period = 'overall', now = new Date()) { return leaderboard(period, now); },
    async leaderboardForMatch(matchId, period = 'overall', now = new Date()) { return leaderboard(period, now, matchId); },
    async pendingFixtures() {
      return (await getTursoRows(client, 'SELECT DISTINCT fixture_id FROM fan_predictions WHERE settled_at IS NULL')).map(row => row.fixture_id);
    },
    async evaluate(fixture, now = new Date()) {
      if (fixture.status !== 'completed') return;
      const rows = await getTursoRows(client, 'SELECT * FROM fan_predictions WHERE fixture_id = ? AND settled_at IS NULL', [fixture.id]);
      for (const row of rows) {
        let points;
        if (row.kind === 'winner' && fixture.winnerId != null) points = row.value === String(fixture.winnerId) ? 10 : 0;
        if (row.kind === 'innings') {
          const score = fixture.innings.find(item => Number(item.number) === row.innings)?.runs;
          if (Number.isFinite(score)) { const delta = Math.abs(Number(row.value) - score); points = delta === 0 ? 10 : delta <= 10 ? 5 : 0; }
        }
        if (points !== undefined) await client.execute(`UPDATE fan_predictions SET points = ?, settled_at = ?
          WHERE subject = ? AND fixture_id = ? AND kind = ? AND innings = ? AND settled_at IS NULL`,
        [points, now.toISOString(), row.subject, row.fixture_id, row.kind, row.innings]);
      }
    },
    async close() { /* shared client is closed by its owner */ }
  };
}
