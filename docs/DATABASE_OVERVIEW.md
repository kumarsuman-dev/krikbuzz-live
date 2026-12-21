# Database overview

The stores use Node's `node:sqlite` `DatabaseSync` with the same `DATABASE_PATH`. The default is `krikbuzz.sqlite`. Tables are created on startup by the modules below, with additive column migrations where needed. The schemas are defined in source, not in a separate migration runner.

| Table | Key and main fields | Owner |
| --- | --- | --- |
| `match_state` | `id` primary key, `seq`, JSON `state` | `src/store.js` |
| `balls` | Composite key `match_id,seq`, JSON `payload` | `src/store.js` |
| `provider_deliveries` | Key `fixture_id,delivery_id`; unique `fixture_id,seq`; JSON `payload`, `revision` | `src/scorearchive.js` |
| `provider_events` | Key `fixture_id,seq`; `kind`, `delivery_seq`, JSON `payload`, `revision` | `src/scorearchive.js` |
| `provider_snapshots` | `fixture_id` primary key, JSON `payload` | `src/scorearchive.js` |
| `provider_snapshot_times` | `fixture_id` primary key, `observed_at` | `src/scorearchive.js` |
| `ball_commentary` | Key `match_id,seq`; `text`, `source` | `src/commentaryqueue.js` |
| `commentary_jobs` | Key `match_id,seq`; JSON `payload`, `version`, `attempts`, `available_at` | `src/commentaryqueue.js` |
| `commentary_backoff` | Singleton `id`, `until_ms` | `src/commentaryqueue.js` |
| `innings_summary_jobs` | Key `fixture_id,innings`; JSON `payload`, `attempts`, `available_at` | `src/commentaryqueue.js` |
| `innings_summary_results` | Key `fixture_id,innings`; JSON `payload`, JSON `result` | `src/commentaryqueue.js` |
| `fan_predictions` | Key `subject,fixture_id,kind,innings`; `value`, `deadline`, `created_at`, `settled_at`, `points` | `src/predictions.js` |
| `over_predictions` | Key `subject,match_id,innings,over_number`; `bucket`, `points`, `settled_at`, `created_seq` | `src/predictions.js` |
| `match_chat` | Autoincrement `id`; `match_id`, `subject`, `username`, `text`, `created_at`, `submission_key` | `src/chat.js` |

## Relationships

Demo balls refer to the demo match by `match_id`. Provider events refer to an original delivery sequence within a fixture. Provider commentary uses `sportmonks:<fixture_id>` as its match ID, while demo commentary uses `demo`. Prediction and chat subjects are stored as text. The current schema has no users table or account foreign keys.

These relationships are maintained by application code and key constraints. The table definitions do not declare foreign keys. Chat has an index on `match_id,id` and a unique index on `match_id,subject,submission_key`. Demo balls have an index for innings and over lookups.

## Consistency and recovery

Demo state, its new ball and the commentary job are written in one transaction. Provider observation writes delivery changes, events, snapshots and jobs together. Corrections increment the delivery revision and append an event. The worker checks job versions before committing commentary. Summary jobs compare their stored input with corrected scorecard facts.

Prediction settlement updates only unsettled rows. Demo recovery can settle or void pending overs from persisted balls. The database stores no public account records. The leaderboard aggregates settled prediction rows on read.

The demo store enables SQLite WAL mode. A file-backed database is needed to retain state after restart. Backups, restore procedures and operational retention have not been verified by this documentation.
