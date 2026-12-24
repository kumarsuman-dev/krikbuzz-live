import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const migrationDirectory = fileURLToPath(new URL('./migrations/', import.meta.url));
const ledgerSql = `CREATE TABLE IF NOT EXISTS turso_schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
)`;

const migrationChecksum = sql => createHash('sha256').update(sql, 'utf8').digest('hex');
const migrationFailureContexts = new WeakMap();

/** CLI-safe diagnostics. Never include provider messages, URLs, tokens, or arbitrary error codes. */
export function formatTursoMigrationFailure(error) {
  const context = error && (typeof error === 'object' || typeof error === 'function')
    ? migrationFailureContexts.get(error) : null;
  const category = context ? 'migration_statement_failed' : 'startup_or_database_error';
  const diagnostic = { service: 'turso_migration', event: 'failed', category };
  if (context) {
    diagnostic.migrationVersion = context.version;
    diagnostic.migrationName = context.name;
  }
  return JSON.stringify(diagnostic);
}

/** Split the static SQL migration files into statements without splitting quoted semicolons. */
export function splitSqlStatements(sql) {
  if (typeof sql !== 'string') throw new TypeError('Migration SQL must be a string');
  const statements = [];
  let start = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i], next = sql[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') { blockComment = false; i++; }
      continue;
    }
    if (quote) {
      if (ch === quote) {
        if (next === quote && quote !== ']') { i++; continue; }
        quote = null;
      } else if (quote === ']' && ch === ']') quote = null;
      continue;
    }
    if (ch === '-' && next === '-') { lineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { blockComment = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '[') { quote = ']'; continue; }
    if (ch === ';') {
      const statement = sql.slice(start, i).trim();
      if (statement) statements.push(statement);
      start = i + 1;
    }
  }
  if (quote || blockComment) throw new Error('Unterminated SQL quote or comment in migration');
  const tail = sql.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

export function validateMigrations(migrations) {
  if (!Array.isArray(migrations)) throw new TypeError('Migrations must be an array');
  const seenVersions = new Set(), seenNames = new Set();
  for (let i = 0; i < migrations.length; i++) {
    const migration = migrations[i];
    if (!migration || !Number.isInteger(migration.version) || migration.version !== i + 1 ||
        typeof migration.name !== 'string' || !/^\d{3}_[a-z0-9_]+\.sql$/.test(migration.name) ||
        !migration.name.startsWith(String(migration.version).padStart(3, '0') + '_') ||
        typeof migration.sql !== 'string' || !splitSqlStatements(migration.sql).length) {
      throw new Error(`Invalid or nonconsecutive Turso migration at position ${i + 1}`);
    }
    if (seenVersions.has(migration.version) || seenNames.has(migration.name)) {
      throw new Error('Duplicate Turso migration version or name');
    }
    seenVersions.add(migration.version);
    seenNames.add(migration.name);
  }
  return migrations;
}

export async function readTursoMigrations(directory = migrationDirectory) {
  const files = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
  const migrations = [];
  for (const name of files) {
    const match = /^(\d{3})_[a-z0-9_]+\.sql$/.exec(name);
    if (!match) throw new Error(`Invalid Turso migration filename: ${name}`);
    migrations.push({ version: Number(match[1]), name, sql: await readFile(join(directory, name), 'utf8') });
  }
  return validateMigrations(migrations);
}

/**
 * Apply migrations through the official @libsql/client async transaction API.
 * `client` is injected so tests need no SDK or secrets.
 */
export async function migrateTurso(client, migrations = null) {
  if (!client || typeof client.transaction !== 'function') {
    throw new TypeError('A Turso async client with transaction() is required');
  }
  const ordered = validateMigrations(migrations ?? await readTursoMigrations());
  const tx = await client.transaction('write');
  let committed = false;
  try {
    await tx.execute(ledgerSql);
    const columns = await tx.execute('PRAGMA table_info(turso_schema_migrations)');
    if (!(columns.rows ?? []).some(row => row.name === 'checksum')) {
      // Older preflight databases may have the two-column ledger. Add the field,
      // but never synthesize hashes for already-recorded migrations.
      await tx.execute('ALTER TABLE turso_schema_migrations ADD COLUMN checksum TEXT');
    }
    const result = await tx.execute('SELECT version, name, checksum FROM turso_schema_migrations ORDER BY version');
    const appliedRows = result.rows ?? [];
    if (appliedRows.length > ordered.length) {
      throw new Error('Turso migration ledger is newer than the available migrations');
    }
    for (let i = 0; i < appliedRows.length; i++) {
      const expected = ordered[i];
      const row = appliedRows[i];
      if (!expected || Number(row.version) !== expected.version || row.name !== expected.name) {
        throw new Error('Applied Turso migrations do not match the available migration sequence');
      }
      const expectedChecksum = migrationChecksum(expected.sql);
      if (typeof row.checksum !== 'string' || !row.checksum) {
        throw new Error(`Applied Turso migration ${row.name} has no checksum; migration history needs explicit review`);
      }
      if (row.checksum !== expectedChecksum) {
        throw new Error(`Applied Turso migration ${row.name} checksum does not match its migration file`);
      }
    }
    const applied = [];
    for (const migration of ordered.slice(appliedRows.length)) {
      try {
        for (const statement of splitSqlStatements(migration.sql)) await tx.execute(statement);
        await tx.execute({
          sql: 'INSERT INTO turso_schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
          args: [migration.version, migration.name, migrationChecksum(migration.sql), new Date().toISOString()]
        });
      } catch (error) {
        if (error && (typeof error === 'object' || typeof error === 'function')) {
          migrationFailureContexts.set(error, { version: migration.version, name: migration.name });
        }
        throw error;
      }
      applied.push(migration.name);
    }
    await tx.commit();
    committed = true;
    return applied;
  } catch (error) {
    if (!committed) {
      try { await tx.rollback(); } catch { /* Preserve the migration error. */ }
    }
    throw error;
  }
}

if (import.meta.main) {
  let client;
  try {
    const url = process.env.TURSO_DATABASE_URL?.trim();
    const authToken = process.env.TURSO_AUTH_TOKEN?.trim();
    if (!url || !authToken) throw new Error('TURSO_DATABASE_URL and TURSO_AUTH_TOKEN are required');
    const { createClient } = await import('@libsql/client');
    client = createClient({ url, authToken });
    const applied = await migrateTurso(client);
    console.log(applied.length ? `Applied Turso migrations: ${applied.join(', ')}` : 'Turso schema is current');
  } catch (error) {
    console.error(formatTursoMigrationFailure(error));
    process.exitCode = 1;
  } finally {
    client?.close?.();
  }
}
