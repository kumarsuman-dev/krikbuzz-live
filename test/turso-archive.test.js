import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openTursoScoreArchive } from '../src/turso/archive.js';

function dbClient({ failOn = '' } = {}) {
  const db = new DatabaseSync(':memory:');
  const execute = (statement, args = []) => {
    const sql = typeof statement === 'string' ? statement : statement.sql;
    const values = typeof statement === 'string' ? args : statement.args ?? [];
    if (failOn && sql.startsWith(failOn)) throw new Error('injected archive write failure');
    if (/^(?:SELECT|PRAGMA)\b/i.test(sql)) return { rows: db.prepare(sql).all(...values), rowsAffected: 0 };
    const result = db.prepare(sql).run(...values);
    return { rows: [], rowsAffected: result.changes, lastInsertRowid: result.lastInsertRowid };
  };
  let lock = Promise.resolve();
  return {
    async execute(statement, args) { return execute(statement, args); },
    async transaction() {
      const previous = lock;
      let release;
      lock = new Promise(resolve => { release = resolve; });
      await previous;
      db.exec('BEGIN IMMEDIATE');
      let done = false;
      const finish = sql => { if (!done) { db.exec(sql); done = true; release(); } };
      return { execute, async commit() { finish('COMMIT'); }, async rollback() { finish('ROLLBACK'); }, close() { finish('ROLLBACK'); } };
    },
    close() { db.close(); },
    db
  };
}

test('provider archive persists ordered events and deduplicates repeated deliveries', async () => {
  const client = dbClient();
  const archive = await openTursoScoreArchive({ client });
  try {
    const fixture = { id: '77', status: 'live', innings: [], balls: [
      { id: '2', runs: 2, extras: 0 }, { id: '1', runs: 1, extras: 0 }
    ] };
    const first = await archive.observe(fixture);
    assert.deepEqual(first.map(item => item.seq), [1, 2]);
    assert.equal((await archive.eventsAsync('77')).length, 2);
    assert.deepEqual(await archive.observe({ ...fixture, balls: [...fixture.balls].reverse() }), []);
    assert.equal(archive.lastEvent('77'), 2);
    assert.equal(archive.deliveries('77').length, 2);
  } finally { await archive.close(); await client.close(); }
});

test('provider corrections create a later correction event and update the snapshot after commit', async () => {
  const client = dbClient();
  const archive = await openTursoScoreArchive({ client });
  try {
    await archive.observe({ id: '8', status: 'live', innings: [], balls: [{ id: '1', runs: 2 }] });
    const changes = await archive.observe({ id: '8', status: 'live', innings: [], balls: [{ id: '1', runs: 4 }] });
    assert.equal(changes[0].correction, true);
    const events = await archive.eventsAsync('8');
    assert.deepEqual(events.map(event => [event.type, event.seq, event.deliverySeq]), [
      ['ball', 1, 1], ['correction', 2, 1]
    ]);
    assert.equal(events[1].ball.runs, 4);
    assert.equal(archive.snapshot('8').balls[0].runs, 4);
  } finally { await archive.close(); await client.close(); }
});

test('archive write failure rejects before publishing new snapshot or event cache state', async () => {
  const client = dbClient({ failOn: 'INSERT INTO provider_deliveries' });
  const archive = await openTursoScoreArchive({ client });
  try {
    await assert.rejects(archive.observe({ id: '9', status: 'live', innings: [], balls: [{ id: '1', runs: 1 }] }), /injected archive write failure/);
    assert.equal(archive.snapshot('9'), null);
    assert.equal(archive.lastEvent('9'), 0);
    assert.equal(client.db.prepare('SELECT COUNT(*) AS count FROM provider_deliveries').get().count, 0);
  } finally { await archive.close(); await client.close(); }
});
