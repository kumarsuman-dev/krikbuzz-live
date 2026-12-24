import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { batchTurso, normalizeTursoResult } from '../src/turso/client.js';
import { migrateTurso } from '../src/turso/migrate.js';
import { importSqliteToTurso, TURSO_IMPORT_ORDER } from '../src/turso/import-sqlite.js';

function destinationClient({ failOnce = null } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  let gate = Promise.resolve();
  let shouldFail = Boolean(failOnce);
  function run(statement) {
    const sql = typeof statement === 'string' ? statement : statement.sql;
    const args = typeof statement === 'string' ? [] : statement.args ?? [];
    if (shouldFail && failOnce?.(sql, args)) { shouldFail = false; throw new Error('injected import batch failure'); }
    if (/^SELECT\b|^PRAGMA\b/i.test(sql)) return normalizeTursoResult({ rows: db.prepare(sql).all(...args), rowsAffected: 0 });
    const result = db.prepare(sql).run(...args);
    return normalizeTursoResult({ rows: [], rowsAffected: Number(result.changes), lastInsertRowid: result.lastInsertRowid });
  }
  const client = {
    db,
    async execute(statement, args) { return run(typeof statement === 'string' ? { sql: statement, args } : statement); },
    async transaction() {
      const previous = gate;
      let release;
      gate = new Promise(resolve => { release = resolve; });
      await previous;
      db.exec('BEGIN IMMEDIATE');
      let done = false;
      const finish = statement => { if (!done) { db.exec(statement); done = true; release(); } };
      return {
        async execute(statement, args) { return run(typeof statement === 'string' ? { sql: statement, args } : statement); },
        async commit() { finish('COMMIT'); },
        async rollback() { finish('ROLLBACK'); },
        close() { finish('ROLLBACK'); }
      };
    },
    async batch(statements, mode = 'write') {
      if (mode === 'read') return statements.map(run);
      const tx = await client.transaction('write');
      try {
        const results = [];
        for (const statement of statements) results.push(await tx.execute(statement));
        await tx.commit();
        return results;
      } catch (error) { await tx.rollback(); throw error; }
    },
    async close() { db.close(); }
  };
  return client;
}

function sourceFile(t, setup) {
  const directory = mkdtempSync(join(tmpdir(), 'krikbuzz-import-source-'));
  const path = join(directory, 'source.sqlite');
  const db = new DatabaseSync(path);
  try { setup(db); } finally { db.close(); }
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return path;
}

function digest(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }

test('dry run reports source counts, destination compatibility and planned rows without writes', async t => {
  const path = sourceFile(t, db => {
    db.exec(`CREATE TABLE match_state(id TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE balls(match_id TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(match_id, seq));
      INSERT INTO match_state VALUES ('demo', 2, '{"id":"demo","seq":2}');
      INSERT INTO balls VALUES ('demo', 1, '{"seq":1}'), ('demo', 2, '{"seq":2}');`);
  });
  const before = digest(path), client = destinationClient();
  await migrateTurso(client);
  try {
    const report = await importSqliteToTurso({ sourcePath: path, client, dryRun: true });
    assert.equal(report.schemaCompatible, true);
    assert.equal(report.sourceIntegrity, 'ok');
    assert.deepEqual(report.sequenceCheck.source, { stateSeq: 2, maxBallSeq: 2, consistent: true });
    assert.deepEqual(report.sourceTables, ['balls', 'match_state']);
    assert.deepEqual(report.tables.map(item => [item.table, item.sourceRows, item.destinationRows, item.plannedRows]), [
      ['match_state', 1, 0, 1], ['balls', 2, 0, 2]
    ]);
    assert.equal(client.db.prepare('SELECT COUNT(*) AS n FROM balls').get().n, 0);
    assert.equal(client.db.prepare('SELECT COUNT(*) AS n FROM match_state').get().n, 0);
    assert.equal(digest(path), before);
  } finally { await client.close(); }
});

test('import respects dependency ordering and preserves keys, timestamps and ball sequences', async t => {
  const path = sourceFile(t, db => db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE users(id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'fan', status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL);
    CREATE TABLE balls(match_id TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(match_id, seq));
    INSERT INTO users VALUES ('u1','Fan','fan@example.test','opaque-hash','fan','active','2026-01-01','2026-01-02');
    INSERT INTO sessions VALUES ('s1','hashed-token','u1','2027-01-01',NULL,'2026-01-02');
    INSERT INTO balls VALUES ('demo',11,'{"seq":11,"stamp":"exact"}'),('demo',12,'{"seq":12}');
  `));
  const before = digest(path), client = destinationClient();
  await migrateTurso(client);
  try {
    const report = await importSqliteToTurso({ sourcePath: path, client, dryRun: false, batchSize: 1 });
    assert.equal(report.mode, 'imported');
    assert.ok(TURSO_IMPORT_ORDER.indexOf('users') < TURSO_IMPORT_ORDER.indexOf('sessions'));
    const savedSession = client.db.prepare('SELECT id, user_id, created_at FROM sessions').get();
    assert.equal(savedSession.id, 's1');
    assert.equal(savedSession.user_id, 'u1');
    assert.equal(savedSession.created_at, '2026-01-02');
    assert.deepEqual(client.db.prepare('SELECT seq FROM balls ORDER BY seq').all().map(row => row.seq), [11, 12]);
    assert.equal(client.db.prepare("SELECT seq FROM match_state WHERE id='demo'").get(), undefined);
    assert.equal(report.sequenceCheck.source, null, 'sequence verification reports unavailable without a source match_state table');
    assert.equal(digest(path), before);
  } finally { await client.close(); }
});

test('older source tables may omit destination columns that are nullable', async t => {
  const path = sourceFile(t, db => db.exec(`CREATE TABLE fan_predictions(
    subject TEXT NOT NULL, fixture_id TEXT NOT NULL, kind TEXT NOT NULL, innings INTEGER NOT NULL, value TEXT NOT NULL,
    deadline TEXT NOT NULL, created_at TEXT NOT NULL, settled_at TEXT, points INTEGER,
    PRIMARY KEY(subject, fixture_id, kind, innings));
    INSERT INTO fan_predictions VALUES ('fan','fixture','winner',0,'team','2026-12-01','2026-11-30',NULL,NULL);`));
  const client = destinationClient();
  await migrateTurso(client);
  try {
    const dry = await importSqliteToTurso({ sourcePath: path, client, dryRun: true });
    assert.equal(dry.schemaCompatible, true);
    const result = await importSqliteToTurso({ sourcePath: path, client, dryRun: false });
    assert.equal(result.verification[0].verifiedRows, 1);
    assert.equal(client.db.prepare('SELECT user_id FROM fan_predictions').get().user_id, null);
  } finally { await client.close(); }
});

test('repeated imports are idempotent and do not overwrite differing destination records', async t => {
  const path = sourceFile(t, db => db.exec(`CREATE TABLE match_state(id TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL);
    INSERT INTO match_state VALUES ('demo', 8, 'source-state');`));
  const client = destinationClient();
  await migrateTurso(client);
  try {
    const first = await importSqliteToTurso({ sourcePath: path, client, dryRun: false });
    const second = await importSqliteToTurso({ sourcePath: path, client, dryRun: false });
    assert.equal(first.results[0].importedRows, 1);
    assert.equal(second.results[0].importedRows, 0);
    await client.execute("UPDATE match_state SET state='destination-state' WHERE id='demo'");
    assert.equal(client.db.prepare("SELECT state FROM match_state WHERE id='demo'").get().state, 'destination-state');
    const dry = await importSqliteToTurso({ sourcePath: path, client, dryRun: true });
    assert.equal(dry.tables[0].conflicts, 1);
    await assert.rejects(importSqliteToTurso({ sourcePath: path, client, dryRun: false }), /preflight failed/);
    assert.equal(client.db.prepare("SELECT state FROM match_state WHERE id='demo'").get().state, 'destination-state');
  } finally { await client.close(); }
});

test('a destination unique-key collision on a different primary key blocks import preflight', async t => {
  const path = sourceFile(t, db => db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO users VALUES ('source-u','Source User','same@example.test','hash','fan','active','2026-01-01','2026-01-01');`));
  const client = destinationClient();
  await migrateTurso(client);
  try {
    await client.execute(`INSERT INTO users(id, name, email, password_hash, role, status, created_at, updated_at)
      VALUES ('destination-u','Existing User','same@example.test','other-hash','fan','active','2026-01-01','2026-01-01')`);
    const dry = await importSqliteToTurso({ sourcePath: path, client, dryRun: true });
    assert.equal(dry.tables[0].conflicts, 1);
    await assert.rejects(importSqliteToTurso({ sourcePath: path, client, dryRun: false }), /preflight failed/);
    assert.equal(client.db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 1);
  } finally { await client.close(); }
});

test('partial batch failure rolls back that batch and a retry safely resumes', async t => {
  const path = sourceFile(t, db => db.exec(`CREATE TABLE match_state(id TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL);
    CREATE TABLE balls(match_id TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(match_id, seq));
    INSERT INTO match_state VALUES ('demo', 2, 'state');
    INSERT INTO balls VALUES ('demo', 1, '{"seq":1}'), ('demo', 2, '{"seq":2}');`));
  const client = destinationClient({ failOnce: (sql, args) => sql.startsWith('INSERT INTO "balls"') && args[1] === 2 });
  await migrateTurso(client);
  try {
    await assert.rejects(importSqliteToTurso({ sourcePath: path, client, dryRun: false, batchSize: 2 }), /injected import batch failure/);
    assert.equal(client.db.prepare('SELECT COUNT(*) AS n FROM balls').get().n, 0, 'failed write batch rolled back');
    const resumed = await importSqliteToTurso({ sourcePath: path, client, dryRun: false, batchSize: 2 });
    assert.deepEqual(client.db.prepare('SELECT seq FROM balls ORDER BY seq').all().map(row => row.seq), [1, 2]);
    assert.equal(resumed.verification.find(row => row.table === 'balls').verifiedRows, 2);
  } finally { await client.close(); }
});

test('schema mismatches are reported during dry run and block all writes', async t => {
  const path = sourceFile(t, db => db.exec(`CREATE TABLE balls(match_id TEXT NOT NULL, sequence INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(match_id, sequence)); INSERT INTO balls VALUES ('demo', 1, 'ball');`));
  const client = destinationClient();
  await migrateTurso(client);
  try {
    const report = await importSqliteToTurso({ sourcePath: path, client, dryRun: true });
    assert.equal(report.schemaCompatible, false);
    assert.ok(report.compatibilityIssues.some(issue => issue.table === 'balls'));
    await assert.rejects(importSqliteToTurso({ sourcePath: path, client, dryRun: false }), /preflight failed/);
    assert.equal(client.db.prepare('SELECT COUNT(*) AS n FROM balls').get().n, 0);
  } finally { await client.close(); }
});

test('destination sequence-check failure blocks apply before any destination data writes', async t => {
  const path = sourceFile(t, db => db.exec(`CREATE TABLE match_state(id TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL);
    CREATE TABLE balls(match_id TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(match_id, seq));
    INSERT INTO match_state VALUES ('demo', 2, 'source-state');
    INSERT INTO balls VALUES ('demo', 1, '{"seq":1}'), ('demo', 2, '{"seq":2}');`));
  const client = destinationClient({ failOnce: sql => sql.includes("SELECT seq FROM match_state WHERE id = 'demo'") });
  await migrateTurso(client);
  try {
    await assert.rejects(importSqliteToTurso({ sourcePath: path, client, dryRun: false }), error => {
      assert.match(error.message, /preflight failed/);
      assert.ok(error.report.compatibilityIssues.some(issue => issue.reason === 'destination_sequence_check_unavailable'));
      return true;
    });
    assert.equal(client.db.prepare('SELECT COUNT(*) AS count FROM match_state').get().count, 0);
    assert.equal(client.db.prepare('SELECT COUNT(*) AS count FROM balls').get().count, 0);
  } finally { await client.close(); }
});

