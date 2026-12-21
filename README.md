# Krikbuzz Live

A cricket centre with a Sportmonks v2 provider adapter, shared polling, WebSocket delivery and server-sent snapshot fallback, a responsive match centre, and a separate SQLite-backed simulated demo.

## Run

Requires Node.js 26 or newer.

```sh
npm test
CRICKET_API_TOKEN='your-token' node src/server.js
```

Open http://localhost:3000. Without a token, the real-match page reports that the provider is not configured. The explicitly simulated page is at http://localhost:3000/demo.

Optional variables:

| Variable | Purpose |
| --- | --- |
| `CRICKET_API_TOKEN` | Sportmonks Cricket API token |
| `OPENAI_API_KEY` | Enables AI selection of a verified insight |
| `OPENAI_MODEL` | Chat completion model, default `gpt-4o-mini` |
| `PORT` | HTTP port, default 3000 |
| `DATABASE_PATH` | SQLite file for simulated match history |

Set credentials in the server environment. Never put them in browser code or commit them.

## Provider comparison

Research checked December 2026. Confirm pricing and rights directly before subscribing.

| Provider | Coverage and delivery | Published pricing and limits |
| --- | --- | --- |
| [Sportmonks](https://www.sportmonks.com/cricket-api/) | Live fixtures, schedules, innings, player cards, lineup and deliveries; REST polling. Coverage varies by league. | Major €29/month for 26 leagues, World €75 for 64, Enterprise €125 for 100+; 2,000 calls/hour, 14-day trial advertised. VAT excluded. |
| [Cricket Data](https://cricketdata.org/pricing/) | Live scores and fixtures; scorecards and ball-by-ball through corresponding fantasy endpoints. Provider describes free data as minutes behind real time. | Free 100 hits/day; paid plans listed from $5.99/month for 2,000 hits/day. |
| [Sportradar](https://developer.sportradar.com/cricket/reference/cricket-overview) | Cricket v2 offers live scoring, detailed deliveries and statistics where available; official relationships for specified competitions. | Obtain commercial pricing and entitlement from sales. |

Sportmonks is selected for its documented fixture includes and scorecards. Its [terms](https://www.sportmonks.com/terms-of-service/) restrict redistribution through APIs and other interfaces. Its [usage guidance](https://www.sportmonks.com/integrity-support/) discusses use within your own product. Confirm your specific commercial display, caching, AI processing and redistribution rights with the provider before launch. Other providers also require a review of their applicable terms.

## Data flow

The server fetches live IDs and fixtures in a seven-day window either side of today, up to five pages. It polls every 15 seconds and fetches detailed scorecards for live or subscribed matches. WebSocket subscribers receive ordered events and snapshots, with SSE available as a fallback. Snapshot changes include provider corrections. Provider failures retain the last list and report staleness; HTTP 429 triggers backoff.

Sportmonks documents approximately 15-second refreshes. Actual latency depends on provider coverage and network conditions. Monitor the request budget: list polling uses at least 480 calls/hour plus fixture pages and live or subscribed match detail requests. Additional viewers of the same match share the subscription poll. Multiple server instances currently have independent caches and polling.

Routes:

- `GET /api/real/matches`
- `GET /api/real/matches/:id`
- `GET /api/real/matches/:id/stream` (SSE snapshot)
- `GET /api/real/matches/:id/insights`

The legacy `/api/matches` and `/api/matches/demo/balls` routes contain simulated data only.

## Calculations and AI

Provider values are displayed as provider data. Run rates are calculated from legal balls. The optional T20 chase estimate is an illustrative, uncalibrated logistic heuristic using required run rate and wickets lost. For a normal 20-over chase, let R be required runs per over and W be wickets lost. Estimated chase probability is `1 / (1 + exp(-((8-R)*0.42 - W*0.32)))`. This excludes revised targets, rain, pitch, team strength and other factors, so it must not be treated as a reliable forecast. The estimate is withheld when the necessary innings data is missing.

When configured, the AI selects an ID from computed factual statements. Only an existing statement is rendered. AI failure leaves the calculated facts available. This is constrained commentary selection, not free-form generation.

## Verification and limitations

Unit tests cover scoring, simulation, persistence, handler responses, provider mapping and missing credentials. Provider tests use synthetic fixtures solely in tests. A real token was unavailable during development, so live provider responses and subscription permissions have not been verified end to end. Validate nested field mapping and competition coverage against your subscribed account before launch.

The real-data centre does not yet include fan accounts, persistent user predictions, leaderboards, chat or administration. Provider snapshots are cached in memory. The app is not production-ready. The simulator remains independent of real data.

## Predictions and rankings

The internal prediction store records winner and innings-score forecasts against a supplied account subject and provider fixture. It rejects entries at or after the provider start time. A correct winner earns 10 points. An exact innings score earns 10, within 10 runs earns 5. Other scored predictions earn zero. Accuracy is the fraction earning 10 points. Daily and weekly rankings use UTC settlement dates, with weeks starting Monday.

The server periodically attempts settlement for completed fixtures in its current provider window. Missing winner or innings data remains pending. The public ranking endpoint is `GET /api/leaderboard?period=daily|weekly|overall`. Account registration, authenticated prediction submission and administration are not implemented, so rankings remain empty until the internal store receives predictions. Voided matches and corrected results require further handling.

## Container

```sh
docker compose up --build
```

Supply provider credentials through the environment or a local uncommitted `.env` file. The named volume retains SQLite data. Docker execution has not been verified in this environment.

## Cricket network pages

The homepage links to scores, series, news, player search and the fan leaderboard. Series pages open season standings. Player profiles show available provider career records. Match pages include scorecards, lineups and delivery snapshots. Routes use URL fragments so pages can be bookmarked.

To enable headlines, configure an RSS feed you are licensed to display and its publisher name:

```sh
NEWS_RSS_URL='https://your-licensed-publisher.example/rss' \
NEWS_PUBLISHER='Publisher name' \
CRICKET_API_TOKEN='your-token' node src/server.js
```

Only RSS titles, publication dates, categories and links are displayed. Articles open at the publisher. No news is generated when the feed is unconfigured. Add these variables to the Compose environment if using Docker.

Catalog endpoints are `/api/catalog/leagues`, `/api/catalog/leagues/:id`, `/api/catalog/standings/:seasonId`, `/api/catalog/players/:id` and `/api/players/search?name=...`. Headlines are available at `/api/news`.

The Sportmonks catalog mappings require verification with a subscribed account. Rankings require a separately configured licensed file, and partnerships are derived from available delivery data. Editorial publishing and account/admin workflows remain unavailable. Provider coverage determines which scorecard fields are available.

## Analytics and rankings

Partnerships are derived from provider deliveries only when both batter IDs are present. Runs, legal balls and contributions remain unavailable when the corresponding delivery fields are missing. The observed history can be incomplete when the provider omits deliveries. Verify field mapping against your subscription before relying on these figures.

Tournament hubs retrieve season fixtures and standings. Statistics sum completed fixture scorecards, with a maximum of 100 scorecards per request. Coverage is displayed, including partial totals when the limit or a provider failure is reached. Large seasons can consume substantial provider quota. Results are cached for one hour.

World rankings require a licensed source. Configure `RANKINGS_JSON_PATH` to a local JSON file maintained by your authorized data integration. The expected shape contains `source`, `asOf` and `rankings`. Each ranking has `kind` (team, batting or bowling), `format` (Test, ODI or T20I), `name`, `rank`, optional `rating`, `previousRank` and `history` (date, rank, rating). No ICC rankings are inferred from tournament standings. The file must be mounted into the container if using Docker.

Sportmonks, the licensed RSS publisher, and OpenAI require valid credentials or configuration for live verification. No such credentials were available during development.

## Mandatory feature development status

The account contracts remain incomplete. Real-data transport now prefers WebSockets with SSE snapshot fallback.

The server now archives observed provider deliveries in SQLite with local stable sequence numbers and revision counts. The archive is populated when a fixture detail is fetched. Corrections update the stored record. Local sequence order reflects ingestion order; late historical deliveries are appended.

- `GET /api/real/matches/:id/deliveries?since=0` reads the archive.
- `POST /api/real/matches/:id/ask` accepts a JSON question and answers supported scorecard questions from the stored snapshot.
- `GET /api/real/matches/:id/summary/:innings` returns available factual highlights.
- `GET /api/real/matches/:id/commentary/:seq` returns a saved commentary line when available.

Commentary runs in a background worker. Without an AI key it uses factual templates. With a key the model selects between factual variants. New delivery jobs are durable across restarts. Historical deliveries can create a large AI backlog.

Over prediction storage and scoring are available internally. The simulator scores completed overs automatically. Authenticated submission and real-match over scoring remain unconnected. The demo exposes WebSocket updates and read-only chat history; account workflows remain unavailable.

## Demo WebSocket transport

The simulated match supports `/ws?matchId=demo&since=SEQ`. The server replays persisted deliveries after the cursor, then publishes new `{"type":"ball", ...}` events. The demo page reconnects with its last applied sequence. This transport is local to one server process. Real provider matches use the same hub with an append-only delivery event log and SSE fallback.

WebSocket integration tests open a loopback listener. Run `npm install` and `npm test` with local listening permitted. The suite passed 24 tests during development.

Authenticated over-prediction HTTP endpoints and persistent moderated fan chat remain unimplemented. Account authentication, authorization and abuse-control implementation require separate work. The internal over-prediction store and scoring are available for integration once account workflows exist.

## Fan data status

The internal `submitDemoOver` operation reads the latest demo state and records a prediction in one SQLite transaction. The database permits one entry per subject, innings and over. Completed overs score 10/3/0 points and feed the existing leaderboard. These internal methods require an account identity supplied by a future authenticated integration. No public prediction write endpoint is exposed.

Chat storage supports append and paginated history. Read demo history with `GET /api/matches/demo/chat?since=0`. The WebSocket hub can broadcast persisted chat events from the internal chat service. There is no public chat write endpoint. Account integration, per-user limits and AI moderation remain unimplemented. Real-match over prediction and chat workflows remain unconnected.

## Integration audit

The latest local audit passed 30 automated tests with loopback networking enabled. Tests cover WebSocket reconnect and replay, chat broadcast, prediction scoring, 5,000 simulated deliveries and persistence across separate processes. A separate server restart check retained six deliveries and replayed all six.

Browser checks covered the demo scoreboard, live feed, read-only chat empty state, leaderboard, and navigation at default and 390px viewport widths. Provider-backed pages showed configuration messages because no cricket token was supplied. Browser checks were interactive and are not part of the automated test suite.

The demo chat now reads history and displays incoming messages. Prediction and chat submission remain internal pending account integration. AI-backed calls and real match data still need credentials for verification. The Dockerfile now installs production dependencies using `npm ci --omit=dev`. Docker itself was unavailable in the development environment.

## Automated browser checks

```sh
npm ci
npx playwright install chromium
npm test
npm run test:browser
```

Browser tests start an isolated fixture server and temporary SQLite database. They exercise live demo updates, WebSocket reconnect/replay, chat history and incoming messages, leaderboard display, stored-data questions and highlights, and 390px navigation. Fixture data is restricted to the browser test harness. Authenticated prediction submission and chat posting remain unavailable.

The browser suite requires local loopback listening. The production image installs only runtime dependencies. Build and run with `docker compose up --build` when Docker is available. The named volume preserves SQLite data across container restarts.

## Environment configuration

| Variable | Purpose |
| --- | --- |
| `CRICKET_API_TOKEN` | Sportmonks Cricket v2 token with the required competition coverage |
| `OPENAI_API_KEY` | Optional OpenAI API key for factual commentary selection and insights |
| `OPENAI_MODEL` | OpenAI chat-completions model, default `gpt-4o-mini` |
| `PORT` | HTTP port, default 3000 |
| `DATABASE_PATH` | SQLite file, default `krikbuzz.sqlite`; container uses `/data/krikbuzz.sqlite` |
| `NEWS_RSS_URL` | Licensed cricket RSS feed URL |
| `NEWS_PUBLISHER` | Display attribution for the RSS feed |
| `RANKINGS_JSON_PATH` | Local licensed rankings JSON file, if available |

For a local file, run `node --env-file=.env src/server.js` after copying `.env.example` to `.env` and filling in the required values. Compose reads its local `.env` for variable substitution. Keep credentials outside version control.

The live provider and OpenAI calls require valid credentials. Their real responses have not been verified in this environment. Browser tests use isolated fixtures and do not establish provider coverage or AI quality.

## Latest verification

The Node suite passed 32 tests and Playwright passed 5 browser tests with loopback access. A clean temporary production install and startup returned `{"status":"ok"}`. Docker was unavailable, so an actual image build and container restart remain unverified. Separate local server restart and SQLite persistence checks passed.

## Deployment readiness assessment

The application is suitable for a local demonstration. It is not ready for a public production deployment or full assignment sign-off.

### Run locally

Use Node.js 26 (the Docker image uses the same major version). From the project directory:

```sh
npm ci
cp .env.example .env
# Edit .env to supply the integrations you have access to.
node --env-file=.env src/server.js
```

Open http://localhost:3000. Without a cricket token, the real-data pages report that the provider is unavailable; the separate demo remains available. Without an OpenAI key, commentary uses factual templates. `NEWS_RSS_URL` and `NEWS_PUBLISHER` must be set together or both left empty. `PORT` must be an integer from 1 to 65535 and `DATABASE_PATH` must be nonempty. Startup errors are printed to stderr and return a nonzero exit code.

### Container deployment

With Docker and Compose installed, fill in the local `.env` and run

```sh
docker compose up --build -d
docker compose logs -f app
docker compose ps
docker compose down
```

Compose publishes port 3000 and mounts the named `cricket-data` volume at `/data`. The image uses `/data/krikbuzz.sqlite`; container replacement retains the named volume. Removing the volume also removes the stored data. The optional rankings file needs a separate mount and `RANKINGS_JSON_PATH` environment entry in a Compose override. The image installs runtime dependencies from the lockfile. A real Docker build and container restart have not been verified here because the Docker command is unavailable.

### Integration and operational limits

Set `CRICKET_API_TOKEN` for Sportmonks Cricket v2 and the subscribed competitions. Set `OPENAI_API_KEY` and optionally `OPENAI_MODEL` for model-backed commentary. Neither live integration was verified with real credentials in this assessment. RSS requires a licensed feed and publisher attribution. Provider responses and available statistics depend on subscription coverage.

SQLite is local to one instance and needs a persistent writable volume and an operational backup and restore procedure. The WebSocket hub is process-local; real matches use provider polling with SSE fallback. New commentary jobs are persisted with deliveries and resumed on startup. Application logs currently go to stdout and stderr. Shutdown stops polling and timers, closes connected streams and waits for the active commentary worker before closing databases.

The original account and role workflows, authenticated prediction and chat submission, chat rate limiting and AI moderation remain unavailable. Internal prediction and chat storage is not a public submission workflow. Redis multi-instance fan-out, push notifications, offline PWA and voice questions are absent. The innings highlights endpoint returns available factual highlights on request; automatic AI summaries at innings end are incomplete. Provider corrections are archived, but locally assigned sequences reflect ingestion order. No 100,000-fan capacity claim is made.

### Verification

```sh
npm test
npx playwright install chromium
npm run test:browser
```

The latest run passed 34 Node tests and 5 Playwright tests with loopback access. Browser tests use an isolated fixture server. A separate local process check connected to the demo WebSocket, received a ball, stopped with SIGTERM, restarted against the same temporary database and replayed the persisted ball. Both shutdowns exited with code 0 and logged shutdown completion. An invalid port exited with code 1 and an explicit message. `docker --version` failed with command not found. These checks do not establish live provider coverage, model quality or container readiness.

## Latest non-security development status

This section supersedes earlier test counts and feature descriptions above.

- Observed scorecards now receive persisted innings highlights when a later innings is recorded or the fixture is marked completed. Corrections recompute the highlights. The match page displays them automatically.
- Highlights are factual calculations, with up to three lines when scorecard data is available. They are not free-form AI-generated summaries. Only fixtures whose details have been fetched are observed, so an unattended match may not receive highlights.
- The match page displays the latest 20 saved delivery commentary lines. A configured OpenAI model selects from factual candidates; unavailable or invalid responses fall back to factual text. Commentary is produced asynchronously. New delivery jobs are stored in SQLite and resumed after restart.
- Ask the Match handles a limited set of score, leading scorer and leading wicket-taker questions using stored data. Qualified or unsupported questions receive an unavailable response.
- Mobile scorecard tables have keyboard-focusable scroll regions, column headings and labels. A skip link moves focus to the main content.
- The Docker image now defines an HTTP health check for the application process. It does not verify provider availability. A real container build remains unverified because Docker is unavailable in this environment.

### Verification

```sh
npm test
npm run test:browser
```

The latest run passed 40/40 Node tests and 6/6 Playwright tests. New tests cover innings transition detection, corrected snapshots, unsupported questions, factual commentary and mocked model responses. Browser tests use isolated fixtures and cover mobile keyboard navigation and highlight display. No live OpenAI or Sportmonks request was verified in this run.

### Original assignment status

- M1 remains missing. Account and role workflows are not implemented.
- M2 works for the demo and archives observed provider deliveries. Provider coverage and live field mapping require verification.
- M3 works for the demo WebSocket; real matches use SSE snapshots. The 50-client latency target has not been verified.
- M4 has internal prediction locking, scoring and leaderboard storage. Public authenticated submission remains unavailable.
- M5 has internal persistent chat and demo broadcasts. Public posting, per-user limits and AI moderation remain unavailable.
- M6 has asynchronous factual commentary, optional AI selection, limited stored-data questions and observed innings highlights. Full automatic provider coverage and live model behavior remain unverified.
- M7 has responsive layouts, loading and error messages, keyboard improvements and mobile browser coverage. Comprehensive accessibility testing remains outstanding.
- G1 multi-instance Redis fan-out and the bonus push, offline PWA and voice features remain missing. G2 has factual highlights, not an automatic AI-generated innings summary.

The application is not production-ready. Real provider credentials, a licensed news feed where used, and a working Docker environment are needed for external verification.

## Latest persistence and integration update

- The SQLite commentary outbox is written in the same transaction as each new demo or provider delivery. Pending jobs resume on startup. Provider corrections supersede older jobs and invalidate stale commentary. Previously archived deliveries without jobs are not automatically backfilled.
- The worker runs independently of score broadcasting and yields during large factual backfills. It currently assumes one application process. AI requests can still accumulate behind a slow provider.
- The demo page displays aggregate over-prediction counts and scoring status through `GET /api/matches/demo/predictions`. It remains read-only. Chat history and incoming demo messages remain visible. Account, prediction submission and chat posting workflows remain unavailable.
- Provider snapshots compare explicitly matched delivery totals with the scorecard. A difference can indicate incomplete provider coverage. The scorecard is never overwritten by this comparison.
- Local verification passed 44/44 Node tests and 7/7 Playwright tests. Tests include commentary recovery and correction, prediction overview, score reconciliation, WebSocket replay and mobile navigation.
- A local process smoke test returned healthy status, stopped cleanly on SIGTERM, restarted with the same SQLite file and retained a delivery and its commentary. Docker was unavailable (`docker --version` returned command not found). Container build and startup remain unverified.
- No live Sportmonks or OpenAI calls were verified. Configure `CRICKET_API_TOKEN`, `OPENAI_API_KEY` and optionally `OPENAI_MODEL` for those integrations. See deployment instructions above.

## Final functional audit

The latest local run passed **45/45 Node tests** and **12/12 Playwright tests**.

```sh
npm test
npm run test:browser
```

A process integration test starts the application against a temporary SQLite database, checks HTTP endpoints, restarts it, verifies WebSocket replay and confirms persisted commentary jobs are completed. Browser tests use isolated fixtures and cover the primary routes at 1536px, 768px and 390px, commentary display, navigation and asynchronous response ordering.

The leaderboard ignores superseded period requests. The demo score view ignores an innings-transition response if a newer ball has already arrived.

### Remaining verification

Sportmonks and OpenAI credentials were unavailable for this audit. Live provider data, real model responses and licensed feed coverage remain unverified. Docker was unavailable, so container build and startup remain unverified. Browser fixtures do not establish real provider behavior.

The original account, authenticated prediction submission and moderated chat workflows remain incomplete. WebSocket replay is implemented for the simulated match; real matches use SSE. Multi-instance fan-out and the 50-client latency target remain unverified or unimplemented. The application is not production-ready. Security implementation and security testing were outside the scope of this functional audit and require separate work.

## Real-match WebSocket delivery

Real fixtures now use `/ws?matchId=123&since=0` as the preferred transport. The demo retains its existing flat ball messages. Real messages contain `type` (`ball` or `correction`), `seq`, `deliverySeq`, `revision` and `ball`. A `snapshot` message carries the latest scorecard and freshness metadata. A `status` message reports a failure before a snapshot is available. The browser reconnects using its last applied event sequence and falls back to SSE after repeated connection failures.

SQLite stores each observed delivery and an append-only event log. New deliveries and corrections receive increasing event sequences. Corrections retain the original `deliverySeq` and increment the delivery revision. A transaction persists the events, snapshot and commentary jobs before publication. Replay and live registration occur synchronously on the server event loop. Existing delivery rows are migrated into the event log on startup; correction history from before this upgrade cannot be reconstructed.

The provider is polled every 15 seconds when available, including live fixtures without viewers. Up to four fixture details are fetched concurrently, with per-fixture request coalescing and provider-wide backoff after rate limits. This increases provider usage with the number of live fixtures. Unchanged responses skip delivery processing. Last known snapshots survive restart and are marked stale until refreshed.

Score reconciliation compares observed runs, wickets and legal balls where the provider supplies the required fields. Extras and run rate are calculated only from known values. The provider scorecard remains authoritative and differences can indicate partial coverage. Common S1/1 innings labels are matched for calculations while original labels remain in API payloads. Missing fields and omitted deliveries do not erase archived observations. A provider withdrawal cannot be inferred from omission alone.

### Verification

```sh
npm test
npm run test:browser
```

The latest run passed 52/52 Node tests and 13/13 Playwright tests. Controlled fixtures cover ordered replay, corrections, multiple matches and clients, partial responses, timeout and rate-limit recovery, restart persistence, and browser reconnection. These are local mock-provider tests. Sportmonks field mapping, live coverage, delivery ordering and actual latency still require verification with a valid `CRICKET_API_TOKEN`. No live provider or OpenAI request was verified in this upgrade.

The hub and polling coordination remain process-local. Large replay histories and provider quotas need capacity planning before deployment. The existing account and moderated submission limitations remain unchanged.

## M4 over predictions

The internal demo prediction store validates innings, over and bucket, locks an over once play begins, and enforces one pick per subject, match, innings and over. It awards 10 points for an exact bucket, 3 for an adjacent bucket and 0 otherwise. Settled picks contribute to daily, weekly and overall rankings. Periods use UTC settlement dates, with weeks starting Monday. Tied points and accuracy share a rank.

Demo settlement resumes from persisted deliveries after a restart. A shortened over is scored using its observed runs when the innings ends. An unplayed over is voided and does not count toward rankings. Older records receive a default creation sequence of zero during migration.

The demo overview is read-only, and the leaderboard refreshes while open. Public prediction submission, individual history and interactive submission remain unavailable until verified account identity is integrated. There is no public prediction write endpoint. Real-provider over prediction settlement also remains unimplemented; provider coverage and over completeness must be established before enabling it.

The latest local run passed **55/55 Node tests** and **14/14 Playwright tests** using `npm test` and `npm run test:browser`.

## M5 chat integration

Chat history is available at `GET /api/matches/:id/chat?since=ID` for the demo and known provider fixtures. Results are ordered by ID, in pages of 100. WebSocket clients can supply `chatSince=ID` alongside the ball cursor to replay missed chat. Messages are routed only to the matching fixture. The match centre and demo display read-only history and live messages.

The internal SQLite append operation supports optional username and submission-key metadata. Repeating the same submission key for a subject and match returns the existing message without broadcasting again. Existing chat records are preserved by an additive migration.

Authenticated posting, per-user rate limiting, and AI moderation remain unavailable. No public posting endpoint is exposed. Live AI moderation has not been verified. These components require a supported implementation of verified account identity and posting controls before M5 can be completed.

The latest local run passed **58/58 Node tests** and **15/15 Playwright tests** with `npm test` and `npm run test:browser`.

## M6 AI reliability and summaries

Delivery commentary uses a durable SQLite queue. Model selection is restricted to lines constructed from recorded delivery fields. Transient failures retain factual commentary and retry up to three times with backoff. Rate-limit cooldowns and retry times survive restart. Corrections invalidate previous commentary and supersede in-flight jobs.

Completed provider innings enqueue a summary job automatically. The model can reorder recorded highlights while preserving the score first. Missing batting, bowling or event data can leave fewer than three highlights. The summary endpoint falls back to calculated facts until a valid selection is available. Corrected scorecards invalidate stale summary results.

Ask Match supports recorded scores, wickets, completed overs, top scorers, leading bowlers and the previous over when six legal deliveries and their totals are available. Unsupported or incomplete questions receive an unavailable response.

Configure `OPENAI_API_KEY` and optionally `OPENAI_MODEL` for model selection. Local tests use controlled responses and failures. A live OpenAI request was not verified because the key was not configured. The worker currently processes jobs sequentially, so a large backlog can delay AI-selected output.

The latest run passed **63/63 Node tests** and **17/17 Playwright tests** with `npm test` and `npm run test:browser`.
