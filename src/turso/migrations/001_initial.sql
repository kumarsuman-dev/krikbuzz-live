-- Initial Turso schema mirrors the final schemas declared by the current
-- SQLite storage modules. See src/turso/README.md for source/baseline notes.

CREATE TABLE match_state (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  state TEXT NOT NULL
);

CREATE TABLE balls (
  match_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (match_id, seq)
);

CREATE INDEX balls_over_lookup ON balls
  (match_id, json_extract(payload, '$.innings'), json_extract(payload, '$.over'), seq);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX sessions_user_idx ON sessions(user_id);
CREATE INDEX sessions_expiry_idx ON sessions(expires_at);

CREATE TABLE fan_predictions (
  subject TEXT NOT NULL,
  fixture_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  innings INTEGER NOT NULL,
  value TEXT NOT NULL,
  deadline TEXT NOT NULL,
  created_at TEXT NOT NULL,
  settled_at TEXT,
  points INTEGER,
  user_id TEXT,
  PRIMARY KEY (subject, fixture_id, kind, innings)
);

CREATE INDEX fan_prediction_settlement ON fan_predictions(fixture_id, settled_at);
CREATE INDEX fan_prediction_rank ON fan_predictions(settled_at, subject);

CREATE TABLE over_predictions (
  subject TEXT NOT NULL,
  match_id TEXT NOT NULL,
  innings INTEGER NOT NULL,
  over_number INTEGER NOT NULL,
  bucket TEXT NOT NULL,
  points INTEGER,
  settled_at TEXT,
  created_seq INTEGER NOT NULL DEFAULT 0,
  user_id TEXT,
  PRIMARY KEY (subject, match_id, innings, over_number)
);

CREATE TABLE match_chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  username TEXT,
  submission_key TEXT,
  user_id TEXT
);

CREATE INDEX match_chat_history ON match_chat(match_id, id);
CREATE UNIQUE INDEX match_chat_submission
  ON match_chat(match_id, subject, submission_key);

CREATE TABLE provider_deliveries (
  fixture_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  payload TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (fixture_id, delivery_id),
  UNIQUE (fixture_id, seq)
);

CREATE TABLE provider_snapshots (
  fixture_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL
);

CREATE TABLE provider_events (
  fixture_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  delivery_seq INTEGER NOT NULL,
  payload TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (fixture_id, seq)
);

CREATE TABLE provider_snapshot_times (
  fixture_id TEXT PRIMARY KEY,
  observed_at TEXT NOT NULL
);

CREATE TABLE ball_commentary (
  match_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (match_id, seq)
);

CREATE TABLE commentary_backoff (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  until_ms INTEGER NOT NULL
);

CREATE TABLE innings_summary_jobs (
  fixture_id TEXT NOT NULL,
  innings TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (fixture_id, innings)
);

CREATE TABLE innings_summary_results (
  fixture_id TEXT NOT NULL,
  innings TEXT NOT NULL,
  payload TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (fixture_id, innings)
);

CREATE TABLE commentary_jobs (
  match_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  payload TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, seq)
);
