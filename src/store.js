import { DatabaseSync } from 'node:sqlite';
import { createMatch, generateBall } from './simulator.js';
import { initializeCommentaryQueue, enqueueCommentary } from './commentaryqueue.js';
import { openTursoStore } from './turso/store.js';

export function openStore(path, options = {}) {
  if ((options.backend ?? 'sqlite') === 'turso') {
    return openTursoStore({ client: options.client, env: options.env, random: options.random });
  }
  if (options.backend != null && options.backend !== 'sqlite') {
    throw new Error('Unsupported database backend');
  }
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS match_state (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS balls (
      match_id TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY (match_id, seq)
    );
    CREATE INDEX IF NOT EXISTS balls_over_lookup ON balls
      (match_id, json_extract(payload, '$.innings'), json_extract(payload, '$.over'), seq);
  `);
  initializeCommentaryQueue(db);
  const insertState = db.prepare('INSERT OR IGNORE INTO match_state VALUES (?, ?, ?)');
  insertState.run('demo', 0, JSON.stringify(createMatch()));
  const read = db.prepare('SELECT state FROM match_state WHERE id = ?');
  const save = db.prepare('UPDATE match_state SET seq = ?, state = ? WHERE id = ?');
  const add = db.prepare('INSERT INTO balls VALUES (?, ?, ?)');
  const replay = db.prepare('SELECT payload FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq');
  return {
    state(id = 'demo') {
      const row = read.get(id);
      return row ? JSON.parse(row.state) : null;
    },
    advance(random = Math.random) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const state = JSON.parse(read.get('demo').state);
        const result = generateBall(state, random);
        add.run('demo', result.ball.seq, JSON.stringify(result.ball));
        enqueueCommentary(db, 'demo', result.ball.seq, result.ball);
        save.run(result.match.seq, JSON.stringify(result.match), 'demo');
        db.exec('COMMIT');
        return result.ball;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    balls(id, since = 0) {
      return replay.all(id, since).map(row => JSON.parse(row.payload));
    },
    async ballsAfter(id = 'demo', since = 0) { return this.balls(id, since); },
    async latestSeq(id = 'demo') { return this.state(id)?.seq ?? 0; },
    completedOver(id, innings, over, afterSeq = 0) {
      const rows = db.prepare(`SELECT payload FROM balls WHERE match_id = ?
        AND json_extract(payload, '$.innings') = ? AND json_extract(payload, '$.over') = ?
        AND seq > ? ORDER BY seq`).all(id, innings, over, afterSeq);
      let runs = 0;
      for (const row of rows) {
        const ball = JSON.parse(row.payload);
        runs += ball.runs + (ball.extras ?? 0);
        // A final, shortened over also ends when the innings ends.
        if (ball.completedOverRuns != null) return ball.completedOverRuns;
        if (ball.inningsEnded) return runs;
      }
      return null;
    },
    inningsEnded(id, innings, afterSeq = 0) {
      return Boolean(db.prepare(`SELECT 1 FROM balls WHERE match_id = ?
        AND json_extract(payload, '$.innings') = ?
        AND json_extract(payload, '$.inningsEnded') = 1 AND seq > ? LIMIT 1`).get(id, innings, afterSeq));
    },
    close() { db.close(); }
  };
}
