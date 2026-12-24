# Krikbuzz Live — Architecture

## System Diagram

```mermaid
flowchart TB
    Client["Web Client (web/index.html, web/demo.html, sw.js)"]
    HTTP["HTTP Router (src/server.js)"]
    WS["WebSocket Hub (src/ballhub.js)"]
    Auth["Auth & RBAC (src/auth.js, src/authmiddleware.js)"]
    Sim["Demo Simulator (src/simulator.js, src/store.js)"]
    Live["Sportmonks Poller (src/live.js, src/provider.js)"]
    Pred["Predictions & Leaderboard (src/predictions.js)"]
    Chat["Fan Chat & Moderation (src/chat.js, src/moderation.js)"]
    AI["AI Commentary & Ask Match (src/commentary.js, src/matchqa.js)"]
    Push["Web Push (src/push.js)"]
    DB[("SQLite / Turso")]
    Redis[("Redis Pub/Sub (Optional)")]
    OpenAI["OpenAI API (Commentary, Q&A, Moderation)"]

    Client -->|REST / SSE| HTTP
    Client <-->|WS /ws?matchId&since| WS
    HTTP --> Auth
    HTTP --> Pred
    HTTP --> Chat
    HTTP --> AI
    HTTP --> Push
    Sim -->|Every 3s| DB
    Sim -->|Publish ball| WS
    Live -->|Every 15s| DB
    Live -->|Publish real| WS
    WS <-->|Optional multi-instance| Redis
    Chat --> OpenAI
    AI --> OpenAI
```

## Data Model

All core state is persisted in SQLite (`krikbuzz.sqlite` by default) or Turso (`DATABASE_BACKEND=turso`):

- **`users`**: `id`, `email` (unique), `name`, `password_hash` (`scrypt`), `role` (`fan` | `admin`), `disabled`, `created_at`.
- **`sessions`**: `id`, `token_hash` (`HMAC-SHA256` / `SHA-256`), `user_id` (FK -> `users.id`), `expires_at`, `created_at`.
- **`match_state`**: Singleton/match state for `demo` (`id`, `innings`, `seq`, `runs`, `wickets`, `legal_balls`, `target`, `status`).
- **`balls`**: Demo deliveries (`match_id`, `seq`, `innings`, `over`, `ball_in_over`, `runs`, `extras`, `wicket`, `legal`, `batsman`, `bowler`, `commentary`, `created_at`).
- **`over_predictions`**: Fan over predictions (`user_id`, `match_id`, `innings`, `over`, `bucket` [`0-5`, `6-10`, `11+`], `points`, `settled`, `created_at`) with primary key `(user_id, match_id, innings, over)` preventing double predictions.
- **`fan_predictions`**: Fixture-level predictions (`id`, `user_id`, `match_id`, `type`, `pick`, `points`, `settled`).
- **`match_chat`**: Persistent chat messages (`id`, `match_id`, `user_id`, `user_name`, `text`, `created_at`).
- **`ball_commentary`**: Queued & completed AI/factual commentary jobs (`match_id`, `seq`, `text`, `source`, `status`).
- **`push_subscriptions`**: Web Push endpoints & keys (`id`, `user_id`, `endpoint`, `p256dh`, `auth`).
- **`provider_*`**: Sportmonks v2 snapshots, archived deliveries, revisions, and event cursors.

## Key Trade-offs

1. **SQLite (default) vs. Turso / Postgres**:
   - *Choice*: Embedded `node:sqlite` (`DatabaseSync`) by default with optional Turso (`@libsql/client`) for serverless/remote persistence.
   - *Trade-off*: Zero-config local setup and fast single-node transactions, at the cost of single-writer concurrency. Multi-instance scaling uses optional Redis pub/sub (`src/pubsub.js`) for WebSocket fan-out.
2. **Process-local Rate Limiting & Polling vs. Distributed State**:
   - *Choice*: Bounded in-memory sliding-window rate limiters (`src/ratelimit.js`) for auth, chat (5 msg/10s), and Ask Match (20 req/60s).
   - *Trade-off*: Simple, zero-dependency, sub-millisecond checks; in a multi-instance deployment, rate limits are per-process unless backed by Redis.
3. **Grounded AI with Deterministic Fallback**:
   - *Choice*: Ask Match (`src/matchqa.js`) and Commentary (`src/commentary.js`) compute deterministic facts from stored data first, then optionally use OpenAI to phrase them, rejecting any output that invents numbers or names.
   - *Trade-off*: Guarantees zero hallucinated stats and works offline/without an API key, at the cost of more constrained phrasing.
4. **Fail-Closed Moderation in Production**:
   - *Choice*: In `production`, chat moderation (`src/moderation.js`) calls OpenAI Moderation and returns HTTP `503` if unavailable, while `development`/`test` uses a local blocklist.
   - *Trade-off*: Prevents unmoderated abuse in production, requiring `OPENAI_API_KEY` to be configured for live chat.
