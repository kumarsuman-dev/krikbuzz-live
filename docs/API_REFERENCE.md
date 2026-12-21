# API reference

Routes are defined in [src/server.js](../src/server.js), with WebSocket upgrades in [src/ballhub.js](../src/ballhub.js). Responses are JSON unless noted. IDs for provider routes are numeric strings. Examples show shapes, not live cricket data.

## Application and simulated match

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /` | None | HTML application |
| `GET /demo` | None | HTML simulated match page |
| `GET /api/health` | None | `{"status":"ok"}` |
| `GET /api/matches` | None | `{matches:[{id,innings,seq,score}]}` for the demo |
| `GET /api/matches/demo` | None | Demo state with `id`, `seq`, `innings` and `score` |
| `GET /api/matches/demo/balls` | Optional `since` sequence, default 0 | `{balls:[...]}` in sequence order |
| `GET /api/matches/demo/predictions` | None | `{innings,currentOver,currentLocked,nextOver,buckets,rows}`; over numbers are zero-based |
| `GET /api/matches/:id/chat` | Optional `since` message ID, default 0 | `{messages:[{id,match_id,subject,username,text,created_at}]}`, up to 100 per page |
| `GET /api/matches/demo/commentary` | None | `{commentary:[{seq,text,source}]}`, latest 20 |
| `GET /api/leaderboard` | `period=daily\|weekly\|overall`, default overall | `{rankings:[{subject,points,evaluated,correct,rank,accuracy}]}` |

Chat reads accept `demo` or a known provider fixture ID. A demo score contains `runs`, `wickets`, `legalBalls`, `overs` and `runRate`. A prediction overview row contains `innings`, `over`, `bucket`, `predictions`, `settled` and `voided`. Public prediction and chat write endpoints are not implemented.

## Provider matches

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /api/real/matches` | None | `{matches,updatedAt,stale,error}` |
| `GET /api/real/matches/:id` | None | `{match,seq,updatedAt,stale,error?}` |
| `GET /api/real/matches/:id/stream` | None | SSE `snapshot` events with `{match,...state}` |
| `GET /api/real/matches/:id/deliveries` | Optional `since` delivery sequence, default 0 | `{deliveries:[{seq,ball,revision}]}` |
| `GET /api/real/matches/:id/commentary` | None | `{commentary:[{seq,text,source}]}`, latest 20 |
| `GET /api/real/matches/:id/commentary/:seq` | Delivery sequence in path | `{commentary:{text,source}\|null}` |
| `GET /api/real/matches/:id/summary/:innings` | Innings number in path | `{summary,highlights,source?}` |
| `GET /api/real/matches/:id/insights` | None | `{facts,probability,commentary}`; probability or commentary may be null |
| `POST /api/real/matches/:id/ask` | JSON `{"question":"Who is the top scorer?"}` | `{"answer":"..."}` |

A normalized match contains `id`, `source`, `status`, `statusText`, `startsAt`, `format`, `league`, `venue`, `teams`, `innings`, `batting`, `bowling`, `lineup` and `balls`. Available snapshots may also contain `partnerships`, `inningsSummaries` and `deliveryReconciliation`. Missing provider fields can be null. The ask route uses the stored snapshot and returns an unavailable answer for unsupported questions.

## WebSocket

Connect to `/ws?matchId=demo&since=0` or `/ws?matchId=123&since=0`. Optional `chatSince` is the last received chat message ID. The hub replays missed events before live messages.

- Demo `ball` messages contain the demo delivery fields and `seq`.
- Provider `ball` and `correction` messages contain `seq`, `deliverySeq`, `revision` and `ball`. The event cursor advances for corrections too.
- `snapshot` carries the provider match and freshness state. `status` carries a provider status message.
- `chat` carries a `message` object. Chat IDs and delivery sequences are separate.

## Catalog and news

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /api/players/search` | `name`, 2–80 characters | `{players:[{id,name}]}` |
| `GET /api/catalog/leagues` | None | `{data}` list of leagues |
| `GET /api/catalog/leagues/:id` | League ID | `{data}` league with seasons |
| `GET /api/catalog/players/:id` | Player ID | `{data}` player with career records |
| `GET /api/catalog/standings/:id` | Season ID | `{data}` standings rows |
| `GET /api/seasons/:id/fixtures` | Season ID | `{fixtures,complete}` |
| `GET /api/seasons/:id/statistics` | Season ID | `{runScorers,wicketTakers,covered,completed,complete}` |
| `GET /api/cricket-rankings` | None | `{source,asOf,rankings}` or `{rankings:[],error}` |
| `GET /api/news` | None | `{items,updatedAt}` or a result with `error`; items include title, link and publisher |

Provider-dependent routes may return 503 when unconfigured or 502 when an upstream request fails. Invalid parameters can return 400. Unknown routes return 404 and unsupported methods generally return 405. News and rankings can report unavailable data in a successful JSON response. External response coverage has not been verified here.

The real-match summary route returns an empty summary and highlights array when no snapshot exists. When a snapshot exists, it can return a factual summary even if no completed-innings job has run. The ask route accepts a nonempty question of at most 500 characters and answers from the stored snapshot; unsupported questions or missing snapshots return an unavailable answer.

The demo prediction overview is read-only over HTTP. The internal prediction methods and chat append method are not public HTTP submission endpoints. The real-match delivery endpoint uses delivery sequences, whereas the WebSocket cursor uses event sequences, including corrections. These cursors can differ.
