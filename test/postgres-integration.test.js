import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrate } from '../src/db/migrate.js';
import { withTransaction } from '../src/db/transaction.js';

const url = process.env.TEST_POSTGRES_URL;

test('PostgreSQL migrations serialize and rerun in an isolated local schema', { skip: !url }, async () => {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('Invalid local test database configuration'); }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('Integration tests require a loopback PostgreSQL database');
  }
  let admin, pool, created = false;
  const schema = 'krikbuzz_test_' + randomUUID().replaceAll('-', '');
  try {
    const { default: pg } = await import('pg');
    admin = new pg.Pool({ connectionString: url, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    created = true;
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 3 });
    const results = await Promise.all([migrate(pool), migrate(pool)]);
    assert.equal(results.flat().length, 1);
    assert.deepEqual(await migrate(pool), []);
    const { rows } = await pool.query('SELECT version FROM schema_migrations');
    assert.deepEqual(rows.map(row => row.version), [1]);
    await pool.query('CREATE TABLE transaction_probe (id INTEGER PRIMARY KEY)');
    await withTransaction(pool, async client => {
      await client.query('INSERT INTO transaction_probe VALUES ($1)', [1]);
    });
    const failure = new Error('deliberate rollback');
    await assert.rejects(withTransaction(pool, async client => {
      await client.query('INSERT INTO transaction_probe VALUES ($1)', [2]);
      throw failure;
    }), error => error === failure);
    const probe = await pool.query('SELECT id FROM transaction_probe ORDER BY id');
    assert.deepEqual(probe.rows.map(row => row.id), [1]);
    assert.equal(pool.waitingCount, 0);
    assert.equal(pool.idleCount, pool.totalCount);
  } catch {
    throw new Error('Local PostgreSQL integration verification failed');
  } finally {
    await pool?.end();
    try { if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`); }
    finally { await admin?.end(); }
  }
});
