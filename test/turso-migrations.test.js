import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatTursoMigrationFailure,
  migrateTurso,
  readTursoMigrations,
  splitSqlStatements,
  validateMigrations
} from '../src/turso/migrate.js';

function mockClient({ failOn = null, failWith = null, transactionDelay = 0, existingSchema = [], existingLedger = [], legacyLedger = false } = {}) {
  let ledger = structuredClone(existingLedger), schema = new Set(existingSchema), checksumColumn = !legacyLedger;
  let ledgerExists = legacyLedger || existingLedger.length > 0;
  let opened = 0, active = false, lock = Promise.resolve();
  const client = {
    async transaction(mode) {
      assert.equal(mode, 'write');
      let release;
      const previous = lock;
      lock = new Promise(resolve => { release = resolve; });
      await previous;
      opened++;
      assert.equal(active, false);
      active = true;
      const stagedLedger = structuredClone(ledger), stagedSchema = new Set(schema);
      let stagedChecksumColumn = checksumColumn;
      let stagedLedgerExists = ledgerExists;
      let call = 0, finished = false;
      const finish = commit => {
        assert.equal(finished, false);
        if (commit) { ledger = stagedLedger; schema = stagedSchema; checksumColumn = stagedChecksumColumn; ledgerExists = stagedLedgerExists; }
        finished = true;
        active = false;
        release();
      };
      return {
        async execute(statement, ...extraArgs) {
          assert.equal(extraArgs.length, 0, 'transaction.execute must receive one InStatement argument');
          const sql = typeof statement === 'string' ? statement : statement?.sql;
          const args = typeof statement === 'object' && statement !== null ? statement.args ?? [] : [];
          assert.equal(typeof sql, 'string');
          if (transactionDelay) await new Promise(resolve => setTimeout(resolve, transactionDelay));
          call++;
          if (call === failOn) throw failWith ?? new Error('mock migration failure');
          if (sql.startsWith('CREATE TABLE IF NOT EXISTS turso_schema_migrations')) {
            if (!stagedLedgerExists) stagedChecksumColumn = true;
            stagedLedgerExists = true;
            return { rowsAffected: 0, rows: [] };
          }
          if (sql === 'PRAGMA table_info(turso_schema_migrations)') {
            return { rows: stagedChecksumColumn ? [{ name: 'version' }, { name: 'name' }, { name: 'checksum' }, { name: 'applied_at' }] : [{ name: 'version' }, { name: 'name' }, { name: 'applied_at' }] };
          }
          if (sql === 'ALTER TABLE turso_schema_migrations ADD COLUMN checksum TEXT') {
            stagedChecksumColumn = true;
            return { rowsAffected: 0, rows: [] };
          }
          if (sql === 'SELECT version, name, checksum FROM turso_schema_migrations ORDER BY version') {
            return { rows: stagedLedger.map(row => ({ ...row })) };
          }
          if (sql.startsWith('INSERT INTO turso_schema_migrations')) {
            assert.equal(args.length, 4, 'migration ledger insert must bind all four values');
            const [version, name, checksum, appliedAt] = args;
            assert.equal(typeof name, 'string');
            assert.equal(typeof checksum, 'string');
            assert.equal(typeof appliedAt, 'string');
            if (stagedLedger.some(row => row.version === version)) throw new Error('duplicate migration');
            stagedLedger.push({ version, name, checksum, applied_at: appliedAt });
            stagedLedger.sort((a, b) => a.version - b.version);
            return { rowsAffected: 1, rows: [] };
          }
          if (/^CREATE TABLE\s/i.test(sql) && stagedSchema.has(sql)) {
            throw new Error('table already exists');
          }
          stagedSchema.add(sql);
          return { rowsAffected: 0, rows: [] };
        },
        async commit() { finish(true); },
        async rollback() { finish(false); }
      };
    },
    state() { return { ledger: structuredClone(ledger), schema: [...schema], opened, active }; }
  };
  return client;
}

test('migration files are ordered and define the 16 application tables plus push notification tables', async () => {
  const migrations = await readTursoMigrations();
  assert.deepEqual(migrations.map(m => [m.version, m.name]), [
    [1, '001_initial.sql'],
    [2, '002_push_notifications.sql']
  ]);
  const statements = splitSqlStatements(migrations[0].sql);
  const tableNames = statements.map(sql => /^CREATE TABLE (\w+)/i.exec(sql.replace(/^--.*$/gm, '').trim())?.[1]).filter(Boolean);
  assert.equal(tableNames.length, 16);
  assert.deepEqual(tableNames.sort(), [
    'ball_commentary', 'balls', 'commentary_backoff', 'commentary_jobs', 'fan_predictions',
    'innings_summary_jobs', 'innings_summary_results', 'match_chat', 'match_state',
    'over_predictions', 'provider_deliveries', 'provider_events', 'provider_snapshot_times',
    'provider_snapshots', 'sessions', 'users'
  ].sort());

  const pushStatements = splitSqlStatements(migrations[1].sql);
  const pushTableNames = pushStatements
    .map(sql => /^CREATE TABLE (\w+)/i.exec(sql.trim())?.[1])
    .filter(Boolean);
  assert.deepEqual(pushTableNames.sort(), ['push_subscriptions', 'push_wicket_notifications']);
  assert.match(migrations[1].sql, /endpoint TEXT PRIMARY KEY/);
  assert.match(migrations[1].sql, /p256dh TEXT NOT NULL/);
  assert.match(migrations[1].sql, /auth TEXT NOT NULL/);
  assert.match(migrations[1].sql, /match_id TEXT NOT NULL/);
  assert.match(migrations[1].sql, /user_id TEXT NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(migrations[1].sql, /created_at TEXT NOT NULL/);
  assert.match(migrations[1].sql, /CREATE INDEX push_subscriptions_match_idx ON push_subscriptions\(match_id\)/);
  assert.match(migrations[1].sql, /push_wicket_notifications \([\s\S]*?match_id TEXT NOT NULL,[\s\S]*?seq INTEGER NOT NULL,[\s\S]*?notified_at TEXT NOT NULL,[\s\S]*?PRIMARY KEY \(match_id, seq\)/);
});

test('all migration DDL executes in local in-memory SQLite with the declared FKs and indexes', async () => {
  const migrations = await readTursoMigrations();
  const db = new DatabaseSync(':memory:');
  try {
    for (const migration of migrations) {
      for (const statement of splitSqlStatements(migration.sql)) db.exec(statement);
    }
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    assert.equal(tables.length, 18);
    const sessionForeignKeys = db.prepare('PRAGMA foreign_key_list(sessions)').all();
    assert.deepEqual(sessionForeignKeys.map(row => [row.table, row.from, row.to]), [['users', 'user_id', 'id']]);
    const chatIndexes = db.prepare('PRAGMA index_list(match_chat)').all();
    assert.ok(chatIndexes.some(index => index.name === 'match_chat_history'));
    assert.ok(chatIndexes.some(index => index.name === 'match_chat_submission' && index.unique === 1));
    const userEmailUnique = db.prepare('PRAGMA index_list(users)').all();
    assert.ok(userEmailUnique.some(index => index.unique === 1));

    const pushColumns = db.prepare('PRAGMA table_info(push_subscriptions)').all();
    assert.deepEqual(pushColumns.map(row => [row.name, row.notnull, row.pk]), [
      ['endpoint', 0, 1], ['p256dh', 1, 0], ['auth', 1, 0], ['match_id', 1, 0],
      ['user_id', 1, 0], ['created_at', 1, 0]
    ]);
    const pushForeignKeys = db.prepare('PRAGMA foreign_key_list(push_subscriptions)').all();
    assert.deepEqual(pushForeignKeys.map(row => [row.table, row.from, row.to, row.on_delete]), [
      ['users', 'user_id', 'id', 'CASCADE']
    ]);
    const pushIndexes = db.prepare('PRAGMA index_list(push_subscriptions)').all();
    assert.ok(pushIndexes.some(index => index.name === 'push_subscriptions_match_idx' && index.unique === 0));

    const notificationColumns = db.prepare('PRAGMA table_info(push_wicket_notifications)').all();
    assert.deepEqual(notificationColumns.map(row => [row.name, row.notnull, row.pk]), [
      ['match_id', 1, 1], ['seq', 1, 2], ['notified_at', 1, 0]
    ]);
  } finally {
    db.close();
  }
});

test('migration file ordering validation rejects gaps, duplicates, and malformed names', () => {
  assert.throws(() => validateMigrations([
    { version: 2, name: '002_later.sql', sql: 'SELECT 1;' }
  ]), /nonconsecutive/);
  assert.throws(() => validateMigrations([
    { version: 1, name: '001_first.sql', sql: 'SELECT 1;' },
    { version: 2, name: '001_duplicate.sql', sql: 'SELECT 1;' }
  ]), /nonconsecutive/);
});

test('SQL splitting preserves semicolons inside quoted values and ignores comments', () => {
  assert.deepEqual(splitSqlStatements("-- comment;\nSELECT 'a;b'; /* ; */ SELECT \"c;d\";"), [
    "-- comment;\nSELECT 'a;b'", '/* ; */ SELECT "c;d"'
  ]);
});

test('a second migration run does not execute the migration again', async () => {
  const client = mockClient();
  const migrations = [{ version: 1, name: '001_first.sql', sql: 'CREATE TABLE a(id INTEGER);' }];
  assert.deepEqual(await migrateTurso(client, migrations), ['001_first.sql']);
  assert.deepEqual(await migrateTurso(client, migrations), []);
  const state = client.state();
  assert.equal(state.ledger.length, 1);
  assert.equal(state.schema.filter(sql => sql === 'CREATE TABLE a(id INTEGER)').length, 1);
  assert.equal(state.opened, 2);
  assert.equal(state.active, false);
});

test('migration ledger parameters are passed as one remote-compatible statement object', async () => {
  const client = mockClient();
  const migration = { version: 1, name: '001_fixture.sql', sql: 'CREATE TABLE fixture(id INTEGER);' };
  assert.deepEqual(await migrateTurso(client, [migration]), ['001_fixture.sql']);
  const [ledgerRow] = client.state().ledger;
  assert.equal(ledgerRow.version, 1);
  assert.equal(ledgerRow.name, '001_fixture.sql');
  assert.match(ledgerRow.checksum, /^[a-f0-9]{64}$/);
  assert.match(ledgerRow.applied_at, /^\d{4}-\d\d-\d\dT/);
});

test('an applied migration file changed under the same version and name fails checksum verification', async () => {
  const client = mockClient();
  const original = [{ version: 1, name: '001_first.sql', sql: 'CREATE TABLE a(id INTEGER);' }];
  await migrateTurso(client, original);
  await assert.rejects(migrateTurso(client, [
    { version: 1, name: '001_first.sql', sql: 'CREATE TABLE a(id INTEGER, label TEXT);' }
  ]), /checksum does not match/);
  assert.equal(client.state().ledger.length, 1);
});

test('legacy applied migration history without checksums fails without rewriting the ledger', async () => {
  const existingLedger = [{ version: 1, name: '001_first.sql', checksum: null }];
  const client = mockClient({ existingLedger, legacyLedger: true });
  await assert.rejects(migrateTurso(client, [
    { version: 1, name: '001_first.sql', sql: 'CREATE TABLE a(id INTEGER);' }
  ]), /has no checksum.*explicit review/);
  assert.deepEqual(client.state().ledger, existingLedger);
  assert.equal(client.state().active, false);
});

test('concurrent migration runners serialize and apply the migration once', async () => {
  const client = mockClient({ transactionDelay: 1 });
  const migrations = [{ version: 1, name: '001_first.sql', sql: 'CREATE TABLE a(id INTEGER);' }];
  const results = await Promise.all([migrateTurso(client, migrations), migrateTurso(client, migrations)]);
  assert.deepEqual(results.sort((a, b) => a.length - b.length), [[], ['001_first.sql']]);
  assert.equal(client.state().ledger.length, 1);
  assert.equal(client.state().schema.length, 1);
  assert.equal(client.state().active, false);
});

test('migration failure rolls back schema and ledger changes and rethrows the cause', async () => {
  const client = mockClient({ failOn: 3 });
  const migrations = [{ version: 1, name: '001_first.sql', sql: 'CREATE TABLE a(id INTEGER); CREATE TABLE b(id INTEGER);' }];
  await assert.rejects(migrateTurso(client, migrations), error => error.message === 'mock migration failure');
  assert.deepEqual(client.state().ledger, []);
  assert.deepEqual(client.state().schema, []);
  assert.equal(client.state().active, false);
});

test('CLI migration diagnostics redact provider secrets and retain safe migration context', async () => {
  const secrets = [
    'https://db-user:db-password@example.test',
    'libsql://private-db.example.test',
    'turso-auth-token-sensitive-value',
    'password-sensitive-value'
  ];
  const driverError = new Error(`request failed ${secrets.join(' ')}`);
  driverError.code = secrets[2];
  const client = mockClient({ failOn: 4, failWith: driverError });
  let failure;
  try {
    await migrateTurso(client, [{ version: 1, name: '001_fixture.sql', sql: 'CREATE TABLE fixture(id INTEGER);' }]);
  } catch (error) {
    failure = error;
  }

  assert.equal(failure, driverError, 'the original error identity remains available internally');
  const cliOutput = formatTursoMigrationFailure(failure);
  assert.match(cliOutput, /"category":"migration_statement_failed"/);
  assert.match(cliOutput, /"migrationVersion":1/);
  assert.match(cliOutput, /"migrationName":"001_fixture\.sql"/);
  for (const secret of secrets) assert.equal(cliOutput.includes(secret), false);
  assert.deepEqual(client.state().ledger, []);
  assert.deepEqual(client.state().schema, []);
  assert.equal(client.state().active, false);
});

test('untracked pre-existing application schema is an error, not silently marked applied', async () => {
  const existing = 'CREATE TABLE a(id INTEGER)';
  const client = mockClient({ existingSchema: [existing] });
  const migrations = [{ version: 1, name: '001_first.sql', sql: existing + ';' }];
  await assert.rejects(migrateTurso(client, migrations), /already exists/);
  assert.deepEqual(client.state().ledger, []);
  assert.deepEqual(client.state().schema, [existing]);
  assert.equal(client.state().active, false);
});

test('file reader rejects migration gaps before the runner executes SQL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'krikbuzz-turso-migrations-'));
  try {
    await mkdir(join(dir, 'nested'));
    await writeFile(join(dir, '001_first.sql'), 'SELECT 1;');
    await writeFile(join(dir, '003_gap.sql'), 'SELECT 3;');
    await assert.rejects(readTursoMigrations(dir), /nonconsecutive/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
