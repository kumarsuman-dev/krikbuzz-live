# Turso Migration Baseline

Read-only baseline of the local SQLite database and source-defined schemas. This report was prepared on 2026-12-23. No application code, schema, or source database rows were changed.

## Git and database selection

- Branch: `main` (tracking `origin/main`)
- Existing working-tree changes at inspection:
  - Modified: `package.json`, `package-lock.json`, `src/matchqa.js`
  - Untracked: `docs/POSTGRES_FOUNDATION.md`, `src/db/`, `test/matchqa-deterministic.test.js`, `test/postgres-foundation.test.js`, `test/postgres-integration.test.js`
- None of these existing changes were edited.
- No `DATABASE_PATH` environment variable was set in the inspection process. `readConfig()` therefore selected its default, `krikbuzz.sqlite`, resolving to `/Users/sumankumar/Documents/CodexProjects/krikbuzz-live/krikbuzz.sqlite`.
- This is the local shell configuration only. It does not establish the production Render path or whether another process/environment uses another database.

## Backup and integrity

The source database had companion `krikbuzz.sqlite-wal` and `krikbuzz.sqlite-shm` files. The SQLite CLI online backup command (`.backup`) was used against the database; only the main database file was not copied.

- New backup: `/Users/sumankumar/Documents/CodexProjects/krikbuzz-live-backups/krikbuzz-baseline-20261223T131646Z.sqlite`
- Backup was absent before creation; it was not overwritten.
- Source `PRAGMA integrity_check`: `ok`
- Backup `PRAGMA integrity_check`: `ok`
- Source and backup both contained the same three tables, row counts, and demo sequence values listed below.
- Backup size: 1,032,192 bytes.

The backup is outside the Git worktree and should be retained securely. It contains application data and should not be committed or shared.

## Tables physically present in the local database

| Table | Actual columns and constraints | Actual indexes | Rows / important values |
|---|---|---|---|
| `balls` | `match_id TEXT NOT NULL`, `seq INTEGER NOT NULL`, `payload TEXT NOT NULL`; primary key `(match_id, seq)` | Primary-key autoindex only. The source declares `balls_over_lookup`, but it is not present in this database snapshot. | 3,707 rows; demo `MIN(seq)=1`, `MAX(seq)=3707` |
| `fan_predictions` | `subject TEXT NOT NULL`, `fixture_id TEXT NOT NULL`, `kind TEXT NOT NULL`, `innings INTEGER NOT NULL`, `value TEXT NOT NULL`, `deadline TEXT NOT NULL`, `created_at TEXT NOT NULL`, nullable `settled_at TEXT`, nullable `points INTEGER`; primary key `(subject, fixture_id, kind, innings)`. Current source code adds nullable `user_id TEXT` on store initialization, but that column is absent from this snapshot. | `fan_prediction_rank(settled_at, subject)`, `fan_prediction_settlement(fixture_id, settled_at)`, primary-key autoindex | 0 rows |
| `match_state` | `id TEXT` primary key, `seq INTEGER NOT NULL`, `state TEXT NOT NULL` | Primary-key autoindex only | 1 row. Demo state sequence 3707; innings 1; 15 runs, 1 wicket, 12 legal balls. Match-state sequence equals latest demo ball sequence. |

There are no other user, session, over-prediction, chat, provider archive, or commentary tables in this database file. Their row counts are **not available**; they are not reported as zero.

## Source-defined inventory of all 16 application tables

The following schemas are declared by the current storage modules. “Absent in baseline DB” means the table was not physically present in the inspected local file; it is not a claim about other database files or production.

| Table | Source-defined columns and key | Source-defined additional indexes | Baseline DB |
|---|---|---|---|
| `match_state` | `id TEXT PRIMARY KEY`, `seq INTEGER NOT NULL`, `state TEXT NOT NULL` | — | Present; 1 row |
| `balls` | `match_id TEXT NOT NULL`, `seq INTEGER NOT NULL`, `payload TEXT NOT NULL`; PK `(match_id, seq)` | `balls_over_lookup(match_id, json_extract(payload,'$.innings'), json_extract(payload,'$.over'), seq)` | Present; 3,707 rows; declared expression index absent |
| `users` | `id TEXT PRIMARY KEY`, `name TEXT NOT NULL`, `email TEXT NOT NULL UNIQUE`, `password_hash TEXT NOT NULL`, `role TEXT NOT NULL DEFAULT 'fan' CHECK role IN ('fan','admin')`, `status TEXT NOT NULL DEFAULT 'active' CHECK status IN ('active','disabled')`, `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL` | Email uniqueness autoindex | Absent in baseline DB |
| `sessions` | `id TEXT PRIMARY KEY`, `token_hash TEXT NOT NULL UNIQUE`, `user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`, `expires_at TEXT NOT NULL`, nullable `revoked_at TEXT`, `created_at TEXT NOT NULL` | `sessions_user_idx(user_id)`, `sessions_expiry_idx(expires_at)`; token uniqueness autoindex | Absent in baseline DB |
| `fan_predictions` | Columns in physical table above; current startup migration adds nullable `user_id TEXT`; composite PK `(subject, fixture_id, kind, innings)` | `fan_prediction_settlement(fixture_id, settled_at)`, `fan_prediction_rank(settled_at, subject)` | Present; 0 rows; `user_id` migration not yet reflected |
| `over_predictions` | `subject TEXT NOT NULL`, `match_id TEXT NOT NULL`, `innings INTEGER NOT NULL`, `over_number INTEGER NOT NULL`, `bucket TEXT NOT NULL`, nullable `points INTEGER`, nullable `settled_at TEXT`; current startup migrations add `created_seq INTEGER NOT NULL DEFAULT 0` and nullable `user_id TEXT`; PK `(subject, match_id, innings, over_number)` | — | Absent in baseline DB |
| `match_chat` | `id INTEGER PRIMARY KEY AUTOINCREMENT`, `match_id TEXT NOT NULL`, `subject TEXT NOT NULL`, `text TEXT NOT NULL`, `created_at TEXT NOT NULL`; current startup migrations add nullable `username TEXT`, `submission_key TEXT`, `user_id TEXT` | `match_chat_history(match_id,id)`, unique `match_chat_submission(match_id,subject,submission_key)` | Absent in baseline DB |
| `provider_deliveries` | `fixture_id TEXT NOT NULL`, `delivery_id TEXT NOT NULL`, `seq INTEGER NOT NULL`, `payload TEXT NOT NULL`, `revision INTEGER NOT NULL DEFAULT 1`; PK `(fixture_id,delivery_id)`, unique `(fixture_id,seq)` | Unique autoindex | Absent in baseline DB |
| `provider_snapshots` | `fixture_id TEXT PRIMARY KEY`, `payload TEXT NOT NULL` | — | Absent in baseline DB |
| `provider_events` | `fixture_id TEXT NOT NULL`, `seq INTEGER NOT NULL`, `kind TEXT NOT NULL`, `delivery_seq INTEGER NOT NULL`, `payload TEXT NOT NULL`, `revision INTEGER NOT NULL`; PK `(fixture_id,seq)` | — | Absent in baseline DB |
| `provider_snapshot_times` | `fixture_id TEXT PRIMARY KEY`, `observed_at TEXT NOT NULL` | — | Absent in baseline DB |
| `ball_commentary` | `match_id TEXT NOT NULL`, `seq INTEGER NOT NULL`, `text TEXT NOT NULL`, `source TEXT NOT NULL`; PK `(match_id,seq)` | — | Absent in baseline DB |
| `commentary_backoff` | `id INTEGER PRIMARY KEY CHECK(id=1)`, `until_ms INTEGER NOT NULL` | — | Absent in baseline DB |
| `innings_summary_jobs` | `fixture_id TEXT NOT NULL`, `innings TEXT NOT NULL`, `payload TEXT NOT NULL`, `attempts INTEGER NOT NULL DEFAULT 0`, `available_at INTEGER NOT NULL DEFAULT 0`; PK `(fixture_id,innings)` | — | Absent in baseline DB |
| `innings_summary_results` | `fixture_id TEXT NOT NULL`, `innings TEXT NOT NULL`, `payload TEXT NOT NULL`, `result TEXT NOT NULL`; PK `(fixture_id,innings)` | — | Absent in baseline DB |
| `commentary_jobs` | `match_id TEXT NOT NULL`, `seq INTEGER NOT NULL`, `payload TEXT NOT NULL`, `version INTEGER NOT NULL DEFAULT 1`, `attempts INTEGER NOT NULL DEFAULT 0`, `available_at INTEGER NOT NULL DEFAULT 0`; PK `(match_id,seq)` | — | Absent in baseline DB |

## Baseline counters requested

| Area | Observed value |
|---|---|
| Demo match | `match_state.seq=3707`; latest persisted demo ball sequence `3707`; 3,707 demo balls |
| Users / sessions | Tables absent; counts unavailable |
| Fixture predictions | `fan_predictions` exists with 0 rows |
| Over predictions | Table absent; count unavailable |
| Chat | Table absent; count/latest ID unavailable |
| Provider deliveries, events, snapshots | Tables absent; counts and event cursors unavailable |
| Commentary and summary jobs/results | Tables absent; counts unavailable |

## Important baseline caveats

1. The current shell did not set `DATABASE_PATH`; the resolved file is the configured default for this inspection. This does not identify any production database.
2. The on-disk schema is behind the current source in at least two places: `fan_predictions.user_id` is absent and `balls_over_lookup` is absent. `openPredictions()` and `openStore()` contain startup schema changes/creation that may bring a database forward when the app opens it. This audit did not open the source database through application storage constructors because that could mutate schema.
3. Other tables may exist in another local DB path or production environment; they were not inspected here.
4. No application tests or external services were run for this baseline task.
