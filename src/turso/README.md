# Turso schema foundation

This directory is separate from `src/db/` (the PostgreSQL foundation). SQLite remains the default backend. The server has explicit Turso adapters for the demo store, provider archive, users/sessions, predictions and chat; Turso is selected only with `DATABASE_BACKEND=turso`. Remote Turso behavior has not been verified in this environment.

`001_initial.sql` defines the current source-declared final form of all 16 application tables and source-declared indexes. The ledger table `turso_schema_migrations` is separate migration metadata, not an application table. Application DDL deliberately uses plain `CREATE` statements: the runner's version ledger makes repeat runs idempotent, while an untracked/pre-existing schema conflict fails instead of being silently skipped by `IF NOT EXISTS`. `migrateTurso()` requires an injected async client, opens a write transaction, checks the ordered ledger and SHA-256 checksum for each applied migration, executes each migration statement and ledger insert in that same transaction, and rolls back on failure. A pre-checksum ledger with existing records fails for explicit review instead of receiving invented checksums. The official `@libsql/client` package is installed as an application dependency; remote behavior remains unverified.

## Schema-source discrepancies

- The baseline local SQLite file physically contained only `match_state`, `balls`, and `fan_predictions`; the other 13 tables were absent from that file. This migration creates the current source-defined schema, not an assertion that those missing local tables had data.
- The baseline `fan_predictions` table had no `user_id`; current `src/predictions.js` adds it as a nullable column. The migration includes that source-declared final column.
- Current `src/predictions.js` adds `created_seq` and nullable `user_id` to `over_predictions`; the initial table definition here includes both.
- Current `src/chat.js` adds nullable `username`, `submission_key`, and `user_id` columns after creating `match_chat`; this migration creates the final combined form and the same history/idempotency indexes.
- `ball_commentary` is declared by both `src/scorearchive.js` and `src/commentaryqueue.js` with the same columns and key; it is defined once here.
- The source defines `balls_over_lookup`, but that expression index was absent in the baseline database. It is included here from source. Actual Turso support for this project's expression-index DDL must be verified against the installed driver/service before cutover.
- The source does not define a bucket `CHECK` for `over_predictions`, extra foreign keys from predictions/chat to users, or other additional constraints. This migration does not add them.

The runner uses the official `@libsql/client` async client's `transaction('write')` / `execute()` / `commit()` / `rollback()` interface. This is the documented client for remote libSQL databases, including SQLite-type databases hosted by Turso. Its interactive write transaction begins with write intent (`BEGIN IMMEDIATE`); `commit()`, `rollback()` and `close()` complete or release that transaction. The driver is installed as a direct dependency. `client.js` adds a lazy shared client, explicit connectivity check, query/row/write/batch helpers, safe BIGINT normalization, and transaction handling. Configuration defaults to SQLite and validates `TURSO_DATABASE_URL` plus `TURSO_AUTH_TOKEN` when Turso is selected. No client is created by default.

## Local configuration and verification

For an explicit Turso-enabled application run, set `DATABASE_BACKEND=turso`, `TURSO_DATABASE_URL`, and `TURSO_AUTH_TOKEN` in the process environment. Never commit credentials. `DATABASE_BACKEND=sqlite` remains the default and uses `DATABASE_PATH`.

The no-network wrapper and configuration tests are `node --test test/turso-client.test.js test/config.test.js`. Migration-runner mock tests are `node --test test/turso-migrations.test.js`. They do not verify credentials, remote connectivity, remote transaction guarantees, or live Turso SQL compatibility.

## SQLite import utility

`src/turso/import-sqlite.js` copies the source-defined application tables from an explicit SQLite file into a separately configured Turso database. It opens the source with SQLite read-only mode and a read transaction. It never changes the source file. The destination must already have migration `001_initial.sql` applied; the utility does not create or alter destination schema.

Required process configuration for either command: `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`. The destination connection is created only when the utility is explicitly run.

1. Keep the original SQLite database and an online backup. For a live/WAL database, create the backup with SQLite's backup API, for example `sqlite3 /path/to/source.sqlite ".backup '/secure/path/source-backup.sqlite'"`. Do not copy only the main database file while WAL is active.
2. Run a read-only plan against the backup and a separately configured destination whose migration is already applied:

   ```sh
   node src/turso/import-sqlite.js --source /secure/path/source-backup.sqlite --dry-run
   ```

   The report includes source tables/counts, destination counts, planned and already-present rows, schema issues, unsupported tables, source integrity and foreign-key checks, demo match-state versus ball sequence values, and conflicting keys. Review it before importing. A schema issue or conflicting row prevents `--apply` from writing.
3. Apply only after reviewing the dry-run report and confirming that the destination is the intended separate database:

   ```sh
   node src/turso/import-sqlite.js --source /secure/path/source-backup.sqlite --apply
   ```

   The order places users before sessions and match state before delivery history. Writes use bounded write batches with `ON CONFLICT DO NOTHING`; after every batch, each source key and every source-column value is checked. Different destination values are never overwritten. A failed batch is transactional; previously committed batches are safe to resume by rerunning the same command.
4. Confirm the final report's per-table source/destination counts, verified row counts and matching demo sequence values. Keep the source and backup unchanged until this verification is complete.

Dry-run performs read-only destination queries but still requires a valid destination connection. Tests use isolated local SQLite databases and mocks; no real Turso account or database is needed. The importer does not run automatically at application startup, and no data import was performed as part of this step.
