import { createMatch, generateBall } from '../simulator.js';
import { createTursoCommentaryQueue, enqueueTursoCommentary } from '../commentaryqueue.js';
import { getTursoClient, getTursoRows, getTursoRow, withTursoWriteTransaction } from './client.js';
import { migrateTurso } from './migrate.js';

function parseBall(row) {
  return JSON.parse(row.payload);
}

function historyFor(balls, id) {
  return balls.get(id) ?? [];
}

/**
 * Open the explicitly selected Turso demo store. Reads are served from a cache
 * hydrated before startup completes, preserving the synchronous store read
 * contract used by predictions and WebSocket replay. Writes are asynchronous.
 */
export async function openTursoStore({ client: injectedClient, env = process.env, random = Math.random } = {}) {
  const client = injectedClient ?? getTursoClient({ env });
  await migrateTurso(client);

  await withTursoWriteTransaction(client, async tx => {
    const initial = createMatch();
    await tx.execute(`INSERT OR IGNORE INTO match_state(id, seq, state) VALUES (?, ?, ?)`,
      ['demo', initial.seq, JSON.stringify(initial)]);
  });

  const savedState = await getTursoRow(client, 'SELECT state FROM match_state WHERE id = ?', ['demo']);
  if (!savedState) throw new Error('Turso demo match state could not be initialized');
  let currentState = JSON.parse(savedState.state);
  const history = new Map();
  history.set('demo', (await getTursoRows(client,
    'SELECT seq, payload FROM balls WHERE match_id = ? ORDER BY seq', ['demo'])).map(parseBall));
  const commentaryQueue = createTursoCommentaryQueue(client);

  const store = {
    backend: 'turso',
    commentaryQueue,
    state(id = 'demo') {
      return id === 'demo' ? structuredClone(currentState) : null;
    },
    async advance(nextRandom = random) {
      let committedBall;
      let committedState;
      await withTursoWriteTransaction(client, async tx => {
        const row = await tx.get('SELECT seq, state FROM match_state WHERE id = ?', ['demo']);
        if (!row) throw new Error('Turso demo match state is unavailable');
        const persisted = JSON.parse(row.state);
        if (Number(row.seq) !== persisted.seq) throw new Error('Turso demo match sequence is inconsistent');
        const result = generateBall(persisted, nextRandom);
        if (!Number.isSafeInteger(result.ball.seq) || result.ball.seq !== Number(row.seq) + 1) {
          throw new Error('Turso demo match sequence allocation failed');
        }
        await tx.execute('INSERT INTO balls(match_id, seq, payload) VALUES (?, ?, ?)',
          ['demo', result.ball.seq, JSON.stringify(result.ball)]);
        await enqueueTursoCommentary(tx, 'demo', result.ball.seq, result.ball);
        const updated = await tx.write('UPDATE match_state SET seq = ?, state = ? WHERE id = ? AND seq = ?',
          [result.match.seq, JSON.stringify(result.match), 'demo', row.seq]);
        if (updated.rowsAffected !== 1) throw new Error('Turso demo match state changed during delivery commit');
        committedBall = result.ball;
        committedState = result.match;
      });
      currentState = committedState;
      historyFor(history, 'demo').push(committedBall);
      return structuredClone(committedBall);
    },
    balls(id, since = 0) {
      return historyFor(history, id).filter(ball => ball.seq > since).map(ball => structuredClone(ball));
    },
    async ballsAfter(id = 'demo', since = 0) {
      return (await getTursoRows(client,
        'SELECT payload FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq', [id, since])).map(parseBall);
    },
    async latestSeq(id = 'demo') {
      const row = await getTursoRow(client, 'SELECT seq FROM match_state WHERE id = ?', [id]);
      return row ? Number(row.seq) : 0;
    },
    completedOver(id, innings, over, afterSeq = 0) {
      let runs = 0;
      for (const ball of historyFor(history, id)) {
        if (ball.innings !== innings || ball.over !== over || ball.seq <= afterSeq) continue;
        runs += ball.runs + (ball.extras ?? 0);
        if (ball.completedOverRuns != null) return ball.completedOverRuns;
        if (ball.inningsEnded) return runs;
      }
      return null;
    },
    inningsEnded(id, innings, afterSeq = 0) {
      return historyFor(history, id).some(ball => ball.innings === innings && ball.inningsEnded && ball.seq > afterSeq);
    },
    recentCommentary(id = 'demo') {
      return commentaryQueue.recentMatchCommentary(id);
    },
    async close() {
      if (typeof client.close === 'function') await client.close();
    }
  };
  return store;
}
