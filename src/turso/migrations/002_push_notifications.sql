CREATE TABLE push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  match_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);

CREATE INDEX push_subscriptions_match_idx ON push_subscriptions(match_id);

CREATE TABLE push_wicket_notifications (
  match_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  notified_at TEXT NOT NULL,
  PRIMARY KEY (match_id, seq)
);
