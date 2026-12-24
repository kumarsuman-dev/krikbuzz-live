import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openTursoStore } from '../src/turso/store.js';
import { getTursoRows } from '../src/turso/client.js';
import { createSerializedTick } from '../src/server.js';

function sqliteTursoMock({ failCommentary = false } = {}) {
  const db = new DatabaseSync(':memory:');
  let gate = Promise.resolve();
  function exec(statement, positionalArgs) {
    const sql = typeof statement === 'string' ? statement : statement.sql;
    const args = typeof statement === 'string' ? positionalArgs ?? [] : statement.args ?? [];
    if (failCommentary && /^INSERT INTO commentary_jobs/.test(sql)) throw new Error('injected commentary write failure');
    if (/^SELECT\b/i.test(sql) || /^PRAGMA\b/i.test(sql)) {
      const rows = db.prepare(sql).all(...args);
      return { rows, columns: [], columnTypes: [], rowsAffected: 0, lastInsertRowid: undefined };
    }
    const result = db.prepare(sql).run(...args);
    return { rows: [], columns: [], columnTypes: [], rowsAffected: result.changes, lastInsertRowid: result.lastInsertRowid };
  }
  return {
    async execute(statement, args) { return exec(typeof statement === 'string' ? { sql: statement, args } : statement); },
    async batch(statements) { return statements.map(exec); },
    async transaction() {
      const previous = gate;
      let release;
      gate = new Promise(resolve => { release = resolve; });
      await previous;
      db.exec('BEGIN IMMEDIATE');
      let closed = false;
      return {
        async execute(statement, args) { return exec(statement, args); },
        async batch(statements) { return statements.map(exec); },
        async commit() { if (!closed) { db.exec('COMMIT'); closed = true; release(); } },
        async rollback() { if (!closed) { db.exec('ROLLBACK'); closed = true; release(); } },
        close() { if (!closed) { db.exec('ROLLBACK'); closed = true; release(); } }
      };
    },
    async close() { db.close(); },
    db
  };
}

test('Turso demo store commits match state, ball and commentary job atomically', async () => {
  const client = sqliteTursoMock();
  const store = await openTursoStore({ client, random: () => 0.5 });
  try {
    const ball = await store.advance();
    assert.equal(store.state().seq, ball.seq);
    assert.deepEqual(store.balls('demo', 0).map(item => item.seq), [ball.seq]);
    assert.equal((await getTursoRows(client, 'SELECT seq FROM commentary_jobs WHERE match_id = ?', ['demo'])).length, 1);
    assert.equal(Number(client.db.prepare('SELECT seq FROM match_state WHERE id = ?').get('demo').seq), ball.seq);
  } finally { await store.close(); }
});

test('concurrent Turso advances serialize without duplicate or missing sequences', async () => {
  const client = sqliteTursoMock();
  const store = await openTursoStore({ client });
  try {
    const balls = await Promise.all(Array.from({ length: 20 }, () => store.advance(() => 0.5)));
    assert.deepEqual(balls.map(ball => ball.seq).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
    assert.equal(store.state().seq, 20);
    assert.equal(store.balls('demo').length, 20);
  } finally { await store.close(); }
});

test('commentary insert failure rolls back ball insertion and match-state update', async () => {
  const client = sqliteTursoMock({ failCommentary: true });
  const store = await openTursoStore({ client });
  try {
    await assert.rejects(store.advance(() => 0.5), /injected commentary write failure/);
    assert.equal(store.state().seq, 0);
    assert.equal(client.db.prepare('SELECT COUNT(*) AS count FROM balls').get().count, 0);
    assert.equal(client.db.prepare('SELECT COUNT(*) AS count FROM commentary_jobs').get().count, 0);
  } finally { await store.close(); }
});

test('pending Turso commentary jobs survive store reopening and can be completed', async () => {
  const client = sqliteTursoMock();
  const first = await openTursoStore({ client });
  const ball = await first.advance(() => 0.5);
  const reopened = await openTursoStore({ client });
  try {
    const job = await reopened.commentaryQueue.nextCommentaryJob();
    assert.equal(job.seq, ball.seq);
    assert.deepEqual(job.ball, ball);
    assert.equal(await reopened.commentaryQueue.completeCommentaryJob(job, 'Recorded delivery.', 'factual'), true);
    assert.deepEqual(await reopened.recentCommentary(), [{ seq: ball.seq, text: 'Recorded delivery.', source: 'factual' }]);
  } finally { await reopened.close(); }
});

test('simulator tick wrapper skips overlapping remote advances', async () => {
  let active = 0, maximum = 0, calls = 0;
  const tick = createSerializedTick(async () => {
    calls++;
    active++;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, 15));
    active--;
  });
  const [first, overlap, third] = await Promise.all([tick(), tick(), tick()]);
  assert.equal(first, true);
  assert.equal(overlap, false);
  assert.equal(third, false);
  assert.equal(calls, 1);
  assert.equal(maximum, 1);
});
