-- Match state and delivery keys mirror the existing store.js schema.
CREATE TABLE match_state (
  id TEXT PRIMARY KEY,
  seq BIGINT NOT NULL,
  state TEXT NOT NULL
);

CREATE TABLE balls (
  match_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (match_id, seq)
);
