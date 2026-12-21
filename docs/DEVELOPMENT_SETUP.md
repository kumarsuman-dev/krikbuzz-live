# Development setup

## Local run

The README specifies Node.js 26 or newer. The application uses `node:sqlite` and `import.meta.main`. From the project directory run

```sh
npm ci
node src/server.js
```

Open `http://localhost:3000/` for the cricket centre and `http://localhost:3000/demo` for the explicitly simulated match. The demo advances every three seconds. Without a cricket provider token, the real-match feed reports that it is not configured.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `PORT` | HTTP listener port | `3000` |
| `DATABASE_PATH` | SQLite file path | `krikbuzz.sqlite` |
| `CRICKET_API_TOKEN` | Sportmonks Cricket v2 access | Unset |
| `OPENAI_API_KEY` | Optional model selection for commentary and insights | Unset |
| `OPENAI_MODEL` | Chat completion model | `gpt-4o-mini` |
| `NEWS_RSS_URL` | Licensed cricket RSS feed | Unset |
| `NEWS_PUBLISHER` | Publisher attribution for the feed | Unset |
| `RANKINGS_JSON_PATH` | Local licensed rankings JSON file | Unset |

`NEWS_RSS_URL` and `NEWS_PUBLISHER` must be configured together. Set variables in the server environment or copy `.env.example` to a local `.env` and run

```sh
node --env-file=.env src/server.js
```

The SQLite directory must exist and be writable. Keep a persistent file when restarting the app if history is needed. Provider coverage, news rights and model availability depend on external services.

## Tests

```sh
npm test
npx playwright install chromium
npm run test:browser
```

The browser suite starts an isolated fixture server on port 3217 with a temporary database. It uses controlled provider data. Node tests also use temporary databases or in-memory SQLite. Passing tests do not establish live provider coverage or model quality.

## Container

The supplied Dockerfile uses Node 26 and installs production dependencies. Compose maps port 3000 and mounts a named volume at `/data`.

```sh
docker compose up --build
```

Compose passes the cricket, OpenAI and news variables shown in `compose.yaml`. The rankings file is not mounted by the supplied Compose configuration. Container execution has not been verified in this documentation task.
