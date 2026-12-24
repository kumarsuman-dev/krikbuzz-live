import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPoolConfig } from '../src/db/pool.js';
import { withTransaction } from '../src/db/transaction.js';
import { safeInteger } from '../src/db/types.js';
import { migrate, readMigrations } from '../src/db/migrate.js';

function connection(handler = async () => ({ rows: [] })) {
  const calls = [], releases = [];
  const client = {
    async query(sql, params) { calls.push([sql, params]); return handler(sql, params); },
    release(discard) { releases.push(discard); }
  };
  return { pool: { async connect() { return client; } }, client, calls, releases };
}

test('pool settings use bounded defaults and explicit overrides', () => {
  assert.throws(() => readPoolConfig({}), /DATABASE_URL/);
  const config = readPoolConfig({ DATABASE_URL: 'postgresql://localhost/example' });
  assert.equal(config.max, 5);
  assert.equal(config.connectionTimeoutMillis, 10000);
  assert.equal(config.idleTimeoutMillis, 30000);
  assert.equal(config.ssl, undefined);
  const remote = readPoolConfig({ DATABASE_URL: 'postgresql://db.example.test/example?sslmode=require', DATABASE_POOL_MAX: '8' });
  assert.equal(remote.max, 8);
  assert.deepEqual(remote.ssl, { rejectUnauthorized: true });
  assert.equal(new URL(remote.connectionString).searchParams.has('sslmode'), false);
  assert.throws(() => readPoolConfig({ DATABASE_URL: 'postgresql://db.example.test/example?sslmode=prefer' }), /verified TLS/);
  assert.throws(() => readPoolConfig({ DATABASE_URL: 'https://db.example.test/example' }), /PostgreSQL URL scheme/);
  for (const value of ['0', '-1', '1.5', '101', 'abc']) {
    assert.throws(() => readPoolConfig({ DATABASE_URL: 'postgresql://localhost/example', DATABASE_POOL_MAX: value }), /DATABASE_POOL_MAX/);
  }
});

test('transaction commits using the checked-out client and releases it', async () => {
  const c = connection();
  assert.equal(await withTransaction(c.pool, async client => {
    assert.equal(client, c.client);
    await client.query('work');
    return 42;
  }), 42);
  assert.deepEqual(c.calls.map(([sql]) => sql), ['BEGIN', 'work', 'COMMIT']);
  assert.deepEqual(c.releases, [false]);
});

test('transaction rolls back and preserves the original error if rollback fails', async () => {
  const original = new Error('work failed');
  const c = connection(async sql => { if (sql === 'ROLLBACK') throw new Error('rollback failed'); });
  await assert.rejects(withTransaction(c.pool, async () => { throw original; }), error => error === original);
  assert.deepEqual(c.calls.map(([sql]) => sql), ['BEGIN', 'ROLLBACK']);
  assert.deepEqual(c.releases, [true]);
});

test('transaction releases the client after BEGIN or COMMIT failure', async () => {
  for (const failing of ['BEGIN', 'COMMIT']) {
    const c = connection(async sql => { if (sql === failing) throw new Error(failing); });
    await assert.rejects(withTransaction(c.pool, async () => 1), new RegExp(failing));
    assert.deepEqual(c.calls.map(([sql]) => sql), failing === 'BEGIN' ? ['BEGIN'] : ['BEGIN', 'COMMIT', 'ROLLBACK']);
    assert.deepEqual(c.releases, [failing === 'BEGIN']);
  }
});

test('integer normalization preserves null and refuses lossy values', () => {
  assert.equal(safeInteger(null), null);
  assert.equal(safeInteger('9007199254740991'), Number.MAX_SAFE_INTEGER);
  assert.equal(safeInteger(-12n), -12);
  for (const value of ['9007199254740992', '-9007199254740992', 1.2, NaN]) {
    assert.throws(() => safeInteger(value), RangeError);
  }
  for (const value of [undefined, '', '1.1', true]) assert.throws(() => safeInteger(value), TypeError);
});

test('migration files are consecutive and invalid names fail', async () => {
  assert.equal((await readMigrations())[0].version, 1);
  const dir = await mkdtemp(join(tmpdir(), 'krikbuzz-migrations-'));
  try {
    await writeFile(join(dir, '002_gap.sql'), 'SELECT 1');
    await assert.rejects(readMigrations(dir), /Invalid or nonconsecutive/);
    await writeFile(join(dir, '001_first.sql'), 'SELECT 1');
    assert.deepEqual((await readMigrations(dir)).map(m => m.version), [1, 2]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('runner orders migrations and skips already applied versions', async () => {
  const ledger = [];
  const c = connection(async (sql, params) => {
    if (sql.startsWith('SELECT version')) return { rows: [...ledger] };
    if (sql.startsWith('INSERT INTO schema_migrations')) ledger.push({ version: params[0], name: params[1], checksum: params[2] });
    return { rows: [] };
  });
  const files = [{ version: 1, name: '001_a.sql', sql: 'FIRST' }, { version: 2, name: '002_b.sql', sql: 'SECOND' }];
  assert.deepEqual(await migrate(c.pool, files), ['001_a.sql', '002_b.sql']);
  assert.deepEqual(await migrate(c.pool, files), []);
  assert.deepEqual(c.calls.filter(([sql]) => ['FIRST', 'SECOND'].includes(sql)).map(([sql]) => sql), ['FIRST', 'SECOND']);
  assert.equal(c.calls.filter(([sql]) => sql.includes('pg_advisory_xact_lock')).length, 2);
});

test('runner rejects changed applied migration content using its stored checksum', async () => {
  const ledger = [];
  const c = connection(async (sql, params) => {
    if (sql.startsWith('SELECT version')) return { rows: [...ledger] };
    if (sql.startsWith('INSERT INTO schema_migrations')) ledger.push({ version: params[0], name: params[1], checksum: params[2] });
    return { rows: [] };
  });
  await migrate(c.pool, [{ version: 1, name: '001_a.sql', sql: 'CREATE TABLE a(id INTEGER);' }]);
  await assert.rejects(
    migrate(c.pool, [{ version: 1, name: '001_a.sql', sql: 'CREATE TABLE a(id INTEGER, value TEXT);' }]),
    /checksum is missing or does not match/
  );
});

test('runner rolls back on migration failure or mismatched history', async () => {
  const c = connection(async sql => {
    if (sql.startsWith('SELECT version')) return { rows: [] };
    if (sql === 'FAIL') throw new Error('migration failed');
    return { rows: [] };
  });
  await assert.rejects(migrate(c.pool, [{ version: 1, name: '001_a.sql', sql: 'FAIL' }]), /migration failed/);
  assert.equal(c.calls.at(-1)[0], 'ROLLBACK');
  const mismatch = connection(async sql => ({ rows: sql.startsWith('SELECT version') ? [{ version: 1, name: 'other.sql' }] : [] }));
  await assert.rejects(migrate(mismatch.pool, []), /do not match/);
  assert.equal(mismatch.calls.at(-1)[0], 'ROLLBACK');
});
