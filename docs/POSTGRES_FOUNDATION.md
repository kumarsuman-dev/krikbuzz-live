# PostgreSQL foundation

The PostgreSQL foundation is separate from the current SQLite application. The application continues using `DATABASE_PATH`. No application storage modules have been switched.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL connection string supplied to the driver | Required only when explicitly invoking the optional PostgreSQL foundation |
| `DATABASE_POOL_MAX` | Maximum pool connections | `5` |
| `DATABASE_CONNECT_TIMEOUT_MS` | Connection timeout | `10000` |
| `DATABASE_IDLE_TIMEOUT_MS` | Idle connection timeout | `30000` |
| `TEST_POSTGRES_URL` | Optional local integration-test database | Tests skipped when absent |

The driver dependency `pg` is included in project dependencies. Remote PostgreSQL URLs use certificate-verified TLS; `sslmode=disable`, `allow`, and `prefer` are rejected for remote hosts. Loopback local development may use plaintext. Neon connectivity has not been verified.

## Usage

After the driver is available and a disposable local database has been configured, run `node src/db/migrate.js` to apply the migration. The runner records ordered versions, stores SHA-256 checksums, rejects changed or checksum-less applied migration history for explicit review, and serializes concurrent migration runs. The initial migration contains only the verified match-state and ball table definitions. Remaining application tables belong to later phases.

Use `getPool()` from `src/db/pool.js` to obtain the shared pool. Call `await closePool()` during shutdown after database work has completed. `withTransaction(pool, callback)` passes the checked-out client to the callback. Run all transaction queries through that client.

`safeInteger()` converts nullable integer values only when they fit the JavaScript safe integer range.

## Tests

Run `node --test test/postgres-foundation.test.js` for dependency-free unit tests. Run `node --test test/postgres-integration.test.js` with `TEST_POSTGRES_URL` pointing to a disposable loopback PostgreSQL database for the integration test. It creates and removes a uniquely named test schema. Without that variable, the integration test is skipped. The `pg` driver must be installed for the integration test.

The tests do not migrate SQLite data or change application startup.
