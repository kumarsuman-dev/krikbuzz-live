import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@libsql/client';
import {
  batchTurso,
  closeTursoClient,
  createTursoClient,
  executeTurso,
  getTursoClient,
  getTursoRow,
  getTursoRows,
  normalizeTursoInteger,
  normalizeTursoResult,
  validateTursoConnection,
  withTursoWriteTransaction,
  writeTurso
} from '../src/turso/client.js';

const env = { TURSO_DATABASE_URL: 'libsql://unit-test.turso.io', TURSO_AUTH_TOKEN: 'unit-test-token' };

function result(rows = [], extra = {}) {
  return { rows, rowsAffected: 0, lastInsertRowid: undefined, columns: [], columnTypes: [], ...extra };
}

test('client is created from Turso environment settings without making a query', () => {
  let received;
  const client = { marker: true };
  assert.equal(createTursoClient({ env, factory: options => { received = options; return client; } }), client);
  assert.deepEqual(received, { url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
});

test('installed official libSQL client exposes the documented async methods without connecting remotely', () => {
  const client = createTursoClient({ env });
  try {
    assert.equal(typeof client.execute, 'function');
    assert.equal(typeof client.batch, 'function');
    assert.equal(typeof client.transaction, 'function');
  } finally {
    client.close();
  }
});

test('official libSQL client supports adapter batches and interactive write transactions locally', async () => {
  const client = createTursoClient({ env, factory: () => createClient({ url: 'file::memory:' }) });
  try {
    await client.execute('CREATE TABLE adapter_check (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    const batch = await batchTurso(client, [
      { sql: 'INSERT INTO adapter_check(id, value) VALUES (?, ?)', args: [1, 'batch'] }
    ], 'write');
    assert.equal(batch[0].rowsAffected, 1);

    await assert.rejects(withTursoWriteTransaction(client, async tx => {
      await tx.execute('INSERT INTO adapter_check(id, value) VALUES (?, ?)', [2, 'rolled back']);
      throw new Error('rollback-check');
    }), /rollback-check/);

    const committed = await withTursoWriteTransaction(client, async tx => {
      await tx.execute('INSERT INTO adapter_check(id, value) VALUES (?, ?)', [3, 'transaction']);
      return tx.get('SELECT COUNT(*) AS count FROM adapter_check');
    });
    assert.equal(committed.count, 2);
    assert.deepEqual((await getTursoRows(client, 'SELECT id, value FROM adapter_check ORDER BY id')),
      [{ id: 1, value: 'batch' }, { id: 3, value: 'transaction' }]);
  } finally {
    client.close();
  }
});

test('client setup rejects missing or malformed settings without echoing values', () => {
  assert.throws(() => createTursoClient({ env: {}, factory: () => ({}) }), /TURSO_DATABASE_URL/);
  assert.throws(() => createTursoClient({ env: { ...env, TURSO_AUTH_TOKEN: '  ' }, factory: () => ({}) }), /TURSO_AUTH_TOKEN/);
  assert.throws(() => createTursoClient({ env: { ...env, TURSO_DATABASE_URL: 'not a url secret-ish' }, factory: () => ({}) }), /valid Turso database URL/);
  assert.throws(() => createTursoClient({ env, factory: () => { throw new Error(env.TURSO_AUTH_TOKEN); } }), error => {
    assert.match(error.message, /Unable to initialize/);
    assert.equal(error.message.includes(env.TURSO_AUTH_TOKEN), false);
    return true;
  });
});

test('Turso rejects unencrypted remote HTTP while allowing explicit local development HTTP', () => {
  assert.throws(() => createTursoClient({
    env: { ...env, TURSO_DATABASE_URL: 'http://remote.example.test' }, factory: () => ({})
  }), /supported database URL scheme/);
  assert.doesNotThrow(() => createTursoClient({
    env: { ...env, TURSO_DATABASE_URL: 'http://127.0.0.1:8080' }, factory: () => ({})
  }));
});

test('query, get, all and write helpers normalize rows and write metadata', async () => {
  const calls = [];
  const client = { async execute(statement) {
    calls.push(statement);
    return result([{ id: 7n, label: 'score', nullable: null, huge: 9007199254740993n, 0: 7n, length: 4 }], {
      rowsAffected: 2n, lastInsertRowid: 7n
    });
  } };
  const executed = await executeTurso(client, 'SELECT ?', [7]);
  assert.deepEqual(calls[0], { sql: 'SELECT ?', args: [7] });
  assert.deepEqual(executed.rows[0], { id: 7, label: 'score', nullable: null, huge: '9007199254740993' });
  assert.equal(executed.rowsAffected, 2);
  assert.equal(executed.lastInsertRowid, 7);
  assert.deepEqual(await getTursoRow(client, 'SELECT 1'), executed.rows[0]);
  assert.deepEqual(await getTursoRows(client, 'SELECT 1'), [executed.rows[0]]);
  assert.deepEqual(await writeTurso(client, 'INSERT INTO x DEFAULT VALUES'), {
    rowsAffected: 2, lastInsertRowid: 7, rows: executed.rows
  });
});

test('BIGINT conversion preserves nulls and does not lose large integer precision', () => {
  assert.equal(normalizeTursoInteger(null), null);
  assert.equal(normalizeTursoInteger(undefined), undefined);
  assert.equal(normalizeTursoInteger(12n), 12);
  assert.equal(normalizeTursoInteger(9007199254740993n), '9007199254740993');
  assert.throws(() => normalizeTursoInteger(Number.MAX_SAFE_INTEGER + 1), /safe integer range/);
  assert.throws(() => normalizeTursoInteger('12'), /number or bigint/);
  assert.equal(normalizeTursoResult(result([], { rowsAffected: 3n })).rowsAffected, 3);
});

test('batch helper explicitly uses atomic write mode and normalizes each result', async () => {
  let mode;
  const client = { async batch(statements, requestedMode) {
    mode = requestedMode;
    assert.deepEqual(statements, ['INSERT INTO a VALUES (1)', { sql: 'INSERT INTO b VALUES (?)', args: [2] }]);
    return [result([], { rowsAffected: 1n }), result([], { rowsAffected: 1 })];
  } };
  const results = await batchTurso(client, ['INSERT INTO a VALUES (1)', { sql: 'INSERT INTO b VALUES (?)', args: [2] }]);
  assert.equal(mode, 'write');
  assert.deepEqual(results.map(item => item.rowsAffected), [1, 1]);
});

test('write transaction commits and sends all callback work through the same transaction', async () => {
  const operations = [];
  const client = { async transaction(mode) {
    assert.equal(mode, 'write');
    return {
      async execute(statement) { operations.push(['tx', statement.sql]); return result([{ value: 9n }]); },
      async batch(statements) { operations.push(['tx-batch', statements.length]); return statements.map(() => result()); },
      async commit() { operations.push(['commit']); },
      async rollback() { operations.push(['rollback']); },
      close() { operations.push(['close']); }
    };
  }, async execute() { throw new Error('base client must not execute inside transaction'); } };
  const returned = await withTursoWriteTransaction(client, async tx => {
    assert.deepEqual(await tx.get('SELECT 9 AS value'), { value: 9 });
    await tx.write('INSERT INTO a VALUES (1)');
    await tx.batch(['INSERT INTO b VALUES (2)']);
    return 'committed';
  });
  assert.equal(returned, 'committed');
  assert.deepEqual(operations, [
    ['tx', 'SELECT 9 AS value'], ['tx', 'INSERT INTO a VALUES (1)'], ['tx-batch', 1], ['commit'], ['close']
  ]);
});

test('transaction rolls back callback failures and preserves them if rollback also fails', async () => {
  const original = new Error('callback failed');
  const operations = [];
  const client = { async transaction() { return {
    async execute() { return result(); },
    async commit() { operations.push('commit'); },
    async rollback() { operations.push('rollback'); throw new Error('rollback failed'); },
    close() { operations.push('close'); }
  }; } };
  await assert.rejects(withTursoWriteTransaction(client, async () => { throw original; }), error => error === original);
  assert.deepEqual(operations, ['rollback', 'close']);
});

test('connectivity check is explicit and returns a generic error on provider failure', async () => {
  let queried = false;
  assert.equal(await validateTursoConnection({ async execute() { queried = true; return result([{ connected: 1 }]); } }), true);
  assert.equal(queried, true);
  await assert.rejects(validateTursoConnection({ async execute() { throw new Error('url and token must not escape'); } }), error => {
    assert.equal(error.message, 'Unable to connect to the configured Turso database');
    return true;
  });
});

test('shared client is lazy, reused, and closed without logging credentials', async () => {
  await closeTursoClient();
  let created = 0, closed = 0;
  const options = { env, factory: () => { created++; return { close() { closed++; } }; } };
  const first = getTursoClient(options);
  assert.equal(getTursoClient(options), first);
  assert.equal(created, 1);
  await closeTursoClient();
  assert.equal(closed, 1);
  assert.notEqual(getTursoClient(options), first);
  await closeTursoClient();
});
