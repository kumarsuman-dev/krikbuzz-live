import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { getPool, closePool } from './pool.js';
import { withTransaction } from './transaction.js';

const directory = fileURLToPath(new URL('./migrations/', import.meta.url));

export async function readMigrations(path = directory) {
  const files = (await readdir(path)).filter(name => name.endsWith('.sql')).sort();
  const migrations = [];
  for (const name of files) {
    const match = /^(\d{3})_[a-z0-9_]+\.sql$/.exec(name);
    if (!match || Number(match[1]) !== migrations.length + 1) {
      throw new Error(`Invalid or nonconsecutive migration name: ${name}`);
    }
    migrations.push({ version: Number(match[1]), name, sql: await readFile(join(path, name), 'utf8') });
  }
  return migrations;
}

export async function migrate(pool, migrations = null) {
  const files = migrations ?? await readMigrations();
  return withTransaction(pool, async client => {
    // Transaction-scoped lock serializes runners, including the first ledger creation.
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [187241, 1]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const { rows: columns } = await client.query(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'schema_migrations'`);
    if (!columns.some(row => row.column_name === 'checksum')) {
      await client.query('ALTER TABLE schema_migrations ADD COLUMN checksum TEXT');
    }
    const { rows } = await client.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version');
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].version !== files[i]?.version || rows[i].name !== files[i]?.name) {
        throw new Error('Applied migrations do not match the available migration sequence');
      }
      if (typeof rows[i].checksum !== 'string' || rows[i].checksum !== migrationChecksum(files[i].sql)) {
        throw new Error(`Applied migration ${rows[i].name} checksum is missing or does not match`);
      }
    }
    const applied = [];
    for (const migration of files.slice(rows.length)) {
      await client.query(migration.sql);
      await client.query('INSERT INTO schema_migrations(version, name, checksum) VALUES ($1, $2, $3)',
        [migration.version, migration.name, migrationChecksum(migration.sql)]);
      applied.push(migration.name);
    }
    return applied;
  });
}

const migrationChecksum = sql => createHash('sha256').update(sql, 'utf8').digest('hex');

if (import.meta.main) {
  try {
    const applied = await migrate(await getPool());
    console.log(applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Database migrations are current');
  } catch {
    console.error('PostgreSQL migration failed. Check database availability and migration definitions.');
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
