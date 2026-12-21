# Functional architecture

## Processes and components

`src/server.js` starts one Node HTTP server, attaches the WebSocket hub, and opens the SQLite-backed stores using the same configured file path. It serves `web/index.html` at `/` and `web/demo.html` at `/demo`. The browser pages use inline modules and the native Fetch, WebSocket and EventSource APIs. The hub and polling coordination are process-local.

The main components are

- `src/provider.js` maps Sportmonks Cricket v2 responses to fixture, innings, delivery, batting, bowling and lineup objects.
- `src/live.js` polls the provider, coalesces detail requests and retains stale snapshots on failures. The timer runs every 15 seconds, with backoff and a maximum of four concurrent detail fetches in the polling loop.
- `src/scorearchive.js` stores provider deliveries, revisions, event cursors and snapshots. `src/reconciliation.js` compares observed totals with the provider scorecard where fields are available. Differences do not replace the provider scorecard.
- `src/store.js`, `src/simulator.js` and `src/cricket.js` implement the separate simulated T20 match. The server advances it every three seconds.
- `src/ballhub.js` distributes persisted events and snapshots to connected clients. SSE snapshots are available as a real-match fallback.
- `src/predictions.js` and `src/chat.js` provide internal persistence and read views. Public prediction and chat posting are unavailable.
- `src/commentary.js`, `src/commentaryqueue.js`, `src/matchqa.js` and `src/insights.js` handle commentary jobs, recorded-data questions, summaries and calculated insights.
- `src/catalog.js`, `src/tournament.js`, `src/news.js` and `src/rankings.js` supply catalog, tournament, headline and rankings views.

## Scoring and persistence

For the demo, `applyDelivery` adds runs and extras, increments wickets on a wicket, and advances legal balls only for legal deliveries. Overs are formatted as whole overs and remaining legal balls. Run rate is runs multiplied by six divided by legal balls, rounded to two decimals. The simulator ends an innings at ten wickets or 120 legal balls and loops after the second innings. `openStore.advance` stores the delivery, queues commentary and updates match state in one transaction.

For provider matches, `observe` deduplicates deliveries by provider ID, assigns local event sequences and persists the snapshot and commentary jobs before publication. A changed delivery produces a correction event with a new event sequence and the original delivery sequence. Omitted fields and missing deliveries do not erase earlier observations. A provider withdrawal cannot be inferred from omission alone. Provider event order reflects local ingestion, not a guarantee about upstream chronology.

## Realtime flow

Clients connect to `/ws?matchId=demo&since=0` or use a numeric provider match ID. The cursor is the last applied event sequence. The hub replays later persisted events in order before registering the connection for live publication on the same event loop. Real-match messages include `ball`, `correction`, `snapshot` and `status` types. Demo ball messages retain the demo delivery fields. Optional `chatSince` replays chat by message ID. Chat IDs are separate from ball sequences.

The browser reconnects with its last applied cursor and falls back to SSE for real matches after repeated WebSocket failures. SSE sends full snapshots and does not provide the WebSocket event replay contract. Provider refresh latency depends on polling and upstream availability. Multi-instance fan-out and load capacity are unverified.

## Predictions and chat

The internal over-prediction store accepts buckets `0-5`, `6-10` and `11+`. A primary key prevents duplicate picks for the same subject, match, innings and over. The demo submission method reads the persisted state in a transaction and rejects started overs. The server scores completed overs as 10, 3 or 0 points and checks stored deliveries on startup; unplayed overs can be voided. Real-provider over settlement is not connected. Separately, internal fixture predictions for a winner or innings score are evaluated when the provider fixture is completed. Winner picks score 10 or 0; innings picks score 10 for an exact score, 5 within 10 runs, and 0 otherwise. The periodic settlement loop checks pending fixture predictions every 30 seconds when the provider is configured.

The leaderboard combines settled `over_predictions` and `fan_predictions`. It sorts by points, then number of exact picks, then subject; equal points and exact-pick counts share a rank. Accuracy is exact picks divided by evaluated picks. Daily and weekly windows use UTC settlement dates, with weeks starting Monday.

Chat is stored in `match_chat` and read in ascending ID order. Internal appends can use a submission key to avoid repeat insertion. The hub broadcasts accepted stored messages to matching subscribers. The UI displays history and live messages read-only.

## Commentary and questions

Delivery jobs are stored in SQLite and processed by a background worker. Factual lines are constructed from recorded fields. When configured, the model selects among those lines; it does not create new score facts. Transient failures retain factual fallback and use bounded retries. Corrections supersede earlier commentary jobs. Completed provider innings queue summary jobs that can reorder recorded highlights; missing fields can yield fewer than three.

Ask Match uses deterministic question forms against the stored snapshot, including scores, wickets, overs, top scorers and sufficiently recorded previous overs. Unsupported questions return an unavailable answer. The optional chase probability in `src/insights.js` is an uncalibrated T20 heuristic and is not an official statistic.

## Pages

`web/index.html` uses hash routes for the home desk, match list, match centre, leaderboard, series, seasons, standings, player search and profiles, news and world rankings. The match centre includes scorecards, observed partnerships, commentary, chat history, Ask Match and available innings highlights. Tables scroll within their containers on narrow screens. The separate demo page displays the simulated score, delivery feed, saved commentary, prediction overview and chat.

These descriptions reflect source behaviour. Live provider coverage, model quality and distributed capacity require external verification.
