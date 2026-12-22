# Krikbuzz Live

A cricket centre with a Sportmonks v2 provider adapter, shared polling, WebSocket delivery and server-sent snapshot fallback, a responsive match centre, persistent SQLite authentication and role-based access control, authenticated over predictions and moderated fan chat, and a separate SQLite-backed simulated T20 demo.

---

## Features & Verification Status

### Implemented and Tested (Local & Automated Suites)
- **Authentication & Roles (M1):** Email/password signup (`fan` role only), login, logout, current-user profile (`/api/auth/me`), `scrypt` password hashing, opaque `SHA-256`/`HMAC-SHA256` session tokens in SQLite (`users`, `sessions`), sliding-window rate limiting, and admin user management (`/api/admin/users`, local CLI `src/create-admin.js`).
- **Simulated Match & Live Replay (M2/M3):** SQLite-backed T20 simulator (`/demo`), monotonic ball sequences, WebSocket `/ws` replay via `since`, and automatic reconnect cursor recovery.
- **Predictions & Leaderboard (M4):** Authenticated demo over predictions (`0-5`, `6-10`, `11+`), one pick per user/innings/over, over locking, `10/3/0` scoring, crash recovery on startup, personal prediction history (`/api/predictions/me`), and UTC daily/weekly/overall leaderboard (`/api/leaderboard`).
- **Chat & Moderation (M5):** Authenticated match chat (`POST /api/matches/:id/chat`), 5 messages / 10 seconds per-user rate limit, independent `chatSince` WebSocket replay, deterministic local blocklist in development/test, OpenAI moderation in production, HTTP `422` for flagged content, and fail-closed HTTP `503` when production moderation is unavailable. Automated integration tests use mocked OpenAI responses; live moderation is not verified without a credential.
- **Grounded Ask Match & Constrained AI Commentary (M6):** Supported recorded-data questions (`POST /api/real/matches/:id/ask` and `/api/matches/:id/ask`) can use OpenAI to phrase answers from stored scorecard, batting, bowling, and recent delivery context. The deterministic answer defines the supported facts; generated wording is rejected if it adds or changes numbers, names, or unsupported terms, then a factual answer is returned. Without a key, unsupported questions, or provider/validation failures, Ask Match uses its deterministic stored-data fallback. The UI labels answers as point-in-time snapshots.
- **Ask Match request limiting:** Both Ask Match POST routes allow 20 requests per 60 seconds by verified user ID when a valid Bearer session is supplied, otherwise by the request socket IP. Excess requests return HTTP `429` and `Retry-After`. Limits are process-local; multi-instance deployments need shared rate-limit state.
- **Responsive UI & Accessibility (M7):** Navy-blue broadcast UI (`web/index.html` and `web/demo.html`) tested across `1536px`, `1280px`, `768px`, `390px`, and `320px` viewports with keyboard focus preservation and screen-reader live regions.

### Implemented, Requiring External Credentials / Infrastructure (Not Externally Verified Here)
- **Sportmonks Cricket v2 Live Feed:** Requires `CRICKET_API_TOKEN` and a paid Sportmonks subscription; tested locally with controlled fixture payloads only.
- **OpenAI Commentary, Ask Match & Chat Moderation:** Commentary and Ask Match use stored match facts and reject unsupported generated output. Production chat moderation uses the OpenAI moderation endpoint and fails closed. These integrations require `OPENAI_API_KEY`; live OpenAI calls were not executed here (verified with mocked fetchers and fallback/fail-closed tests).
- **Licensed News RSS & World Rankings:** Require `NEWS_RSS_URL` + `NEWS_PUBLISHER` and `RANKINGS_JSON_PATH`.

### Not Implemented
- **Multi-instance Redis pub/sub:** WebSocket broadcasting, provider polling, and rate limiting are process-local in a single Node.js process.
- **Real-provider over-by-over prediction settlement:** `POST /api/matches/:id/predictions` supports the simulated `demo` match only (fixture-level `fan_predictions` exist in `src/predictions.js` for internal/periodic evaluation, without a public HTTP submission workflow).
- **WebSocket load evidence:** `node scripts/ws-load-test.js` runs a disposable, loopback-only 50-client demo test with live fan-out, sequence integrity, replay-to-live checks, and local timing. It is not a production or internet-path performance guarantee.
- **Email verification / password reset / push notifications / offline PWA.**

---

## Architecture & Technology Stack

- **Runtime:** Node.js `>= 26` (ES modules, `node:http`, `node:crypto`, `node:sqlite` `DatabaseSync`, `import.meta.main`)
- **Realtime:** `ws` WebSocket server (`src/ballhub.js`) + Server-Sent Events (`GET /api/real/matches/:id/stream`)
- **Frontend:** Vanilla HTML/CSS/ES modules (`web/index.html`, `web/demo.html`)
- **Testing:** `node --test` (`npm test`) and `@playwright/test` (`npm run test:browser`)

| Module | Responsibility |
| --- | --- |
| `src/server.js` | HTTP router, lifecycle management, auth/RBAC/rate-limit enforcement |
| `src/auth.js` | `scrypt` password hashing, `users` & `sessions` SQLite persistence |
| `src/authmiddleware.js` | Bearer token extraction, `authenticate`, `requireAuth`, `requireRole` |
| `src/create-admin.js` | Local CLI to create or promote admin accounts |
| `src/ratelimit.js` | Bounded in-memory sliding-window rate limiter |
| `src/moderation.js` | Chat moderation (OpenAI in production with `503` fail-closed; local blocklist fallback in dev) |
| `src/store.js`, `src/simulator.js`, `src/cricket.js` | Simulated T20 match engine and SQLite delivery log |
| `src/scorearchive.js`, `src/live.js`, `src/provider.js` | Sportmonks polling, delivery deduplication, corrections, and snapshots |
| `src/ballhub.js` | WebSocket hub with independent `since` (match events) and `chatSince` (chat IDs) cursors |
| `src/predictions.js` | Over & fixture prediction persistence, locking, settlement, and leaderboard |
| `src/chat.js` | Persistent match chat history and idempotent insertion |
| `src/commentary.js`, `src/matchqa.js`, `src/insights.js` | Commentary worker, Ask Match, and calculated chase insights |

---

## Local Setup & Environment Configuration

Requires **Node.js 26 or newer**.

```sh
npm ci
cp .env.example .env
```

### Environment Variables

| Variable | Purpose | Default / Requirement |
| --- | --- | --- |
| `PORT` | HTTP server port | `3000` |
| `DATABASE_PATH` | SQLite database file path | `krikbuzz.sqlite` |
| `NODE_ENV` | `development` or `production` | `development` |
| `AUTH_SESSION_SECRET` | HMAC-SHA256 secret for hashing session tokens (`>= 16` non-whitespace chars) | **Required in production**; dev/test falls back to `SHA-256` if unset |
| `SESSION_TTL_HOURS` | Session lifetime in hours (`1–8760`) | `168` (7 days) |
| `AUTH_RATE_LIMIT_MAX` | Max signup/login attempts per window (`1–1000`) | `10` |
| `AUTH_RATE_LIMIT_WINDOW_MS` | Auth rate-limit window in ms (`1000–3600000`) | `60000` |
| `ASK_RATE_LIMIT_MAX` | Ask Match requests allowed per user or fallback IP per window (`1–1000`) | `20` |
| `ASK_RATE_LIMIT_WINDOW_MS` | Ask Match sliding-window duration in ms (`1000–3600000`) | `60000` |
| `OPENAI_API_KEY` | OpenAI key for chat moderation, constrained commentary, and grounded Ask Match generation | **Required in production** for moderated chat (`503` if missing); live AI calls are unverified |
| `OPENAI_MODEL` | Chat completion model for constrained commentary and Ask Match | `gpt-4o-mini` |
| `OPENAI_MODERATION_MODEL` | OpenAI moderation model | `omni-moderation-latest` |
| `CRICKET_API_TOKEN` | Sportmonks Cricket v2 API token | Unset |
| `NEWS_RSS_URL` | Licensed cricket RSS feed URL (paired with `NEWS_PUBLISHER`) | Unset |
| `NEWS_PUBLISHER` | Publisher attribution for RSS feed | Unset |
| `RANKINGS_JSON_PATH` | Path to local licensed rankings JSON file | Unset |

Never put real secrets in `.env.example` or commit `.env`.

### Database Initialization & Admin Account Creation

Tables (`match_state`, `balls`, `provider_*`, `ball_commentary`, `fan_predictions`, `over_predictions`, `match_chat`, `users`, `sessions`) are created automatically on startup using `DATABASE_PATH`. Historical textual `subject` records in `fan_predictions`, `over_predictions`, and `match_chat` are preserved untouched and are never automatically linked to new accounts.

Public signup (`POST /api/auth/signup`) **always** creates `fan` accounts. Provision or promote admins exclusively via the local CLI:

```sh
# Create a new admin (prompts securely with hidden TTY input, or reads ADMIN_BOOTSTRAP_PASSWORD)
node src/create-admin.js --name "Site Admin" --email admin@example.com

# Promote an existing fan account to admin
node src/create-admin.js --promote --email admin@example.com
```

### Running the Application

```sh
# Development
node --env-file=.env src/server.js

# Production (requires AUTH_SESSION_SECRET and OPENAI_API_KEY for moderated chat)
NODE_ENV=production AUTH_SESSION_SECRET='replace-with-strong-secret' OPENAI_API_KEY='sk-...' node src/server.js
```

- Cricket Centre: `http://localhost:3000/`
- Simulated Demo & Over Predictions: `http://localhost:3000/demo`

### Running Tests

```sh
# Backend unit & integration tests
npm test

# Install Chromium once, then run Playwright browser tests (uses isolated fixture server on port 3217)
npx playwright install chromium
npm run test:browser
```

---

## API & WebSocket Reference

### Authentication & Admin Endpoints (`Cache-Control: no-store`)
- `POST /api/auth/signup` — Body `{ name, email, password }`; creates `fan` account; returns `201 { token, user }` (rate-limited `429`, duplicate `409`).
- `POST /api/auth/login` — Body `{ email, password }`; returns `200 { token, user }` (uniform `401` on invalid credentials, `403` if disabled, rate-limited `429`).
- `POST /api/auth/logout` — `Authorization: Bearer <token>`; revokes current session by ID; returns `200 { ok: true }`.
- `GET /api/auth/me` — `Authorization: Bearer <token>`; returns `200 { user }`.
- `GET /api/admin/users` — Admin only (`403` for fans); returns `200 { users }`.
- `PATCH /api/admin/users/:id` — Admin only; body `{ status: "active" | "disabled" }`; disabling revokes active sessions (`400` on self-disable or invalid fields).

### Match, Prediction & Chat Endpoints
- `GET /api/health`, `GET /api/matches`, `GET /api/matches/demo`, `GET /api/matches/demo/balls?since=0`, `GET /api/matches/demo/commentary`, `GET /api/matches/demo/predictions`
- `POST /api/matches/demo/predictions` — Authenticated (`Bearer`); body `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`); returns `201 { prediction }` (`409` if over locked or duplicate).
- `GET /api/predictions/me` — Authenticated (`Bearer`); returns `{ overPredictions, fixturePredictions }`.
- `GET /api/leaderboard?period=daily|weekly|overall` — Aggregated settled predictions.
- `GET /api/matches/:id/chat?since=0` — Public read-only chat history (`demo` or known fixture ID).
- `POST /api/matches/:id/chat` — Authenticated (`Bearer`); body `{ text, submissionKey? }`; rate-limited (`5` / `10s` -> `429`), moderated (`422` rejected, `503` if production OpenAI unavailable), returns `201 { message }`.
- `GET /api/real/matches`, `GET /api/real/matches/:id`, `GET /api/real/matches/:id/stream` (SSE), `GET /api/real/matches/:id/deliveries`, `GET /api/real/matches/:id/commentary`, `GET /api/real/matches/:id/summary/:innings`, `GET /api/real/matches/:id/insights`, `POST /api/real/matches/:id/ask`

### WebSocket (`/ws`)
Connect to `/ws?matchId=demo&since=0&chatSince=0` (or numeric provider fixture ID):
- `since` tracks match event sequences (`ball`, `correction`, `snapshot`, `status`).
- `chatSince` tracks independent chat message IDs (`{ type: "chat", message }`).

---

## Known Limitations

- **Single-process architecture:** In-memory rate limiters, provider polling, and WebSocket fan-out do not share state across multiple Node instances.
- **Reverse-proxy IP rate limiting:** `clientIp()` reads `req.socket?.remoteAddress` and ignores `X-Forwarded-For` until explicit proxy-trust validation is added.
- **Session storage in browser:** The frontend mirrors the Bearer token in `sessionStorage` (cleared on logout/`401`, never `localStorage`). While all DOM rendering uses `textContent` rather than `innerHTML`, `sessionStorage` remains accessible to any script executing in the same origin.
- **TLS:** Terminate HTTPS/WSS at a reverse proxy in deployed environments.
