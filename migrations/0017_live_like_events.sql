-- V101 LIVE: count every like tap as an individual event while preserving legacy totals.
CREATE TABLE IF NOT EXISTS live_like_events (
  id TEXT PRIMARY KEY NOT NULL,
  live_session_id TEXT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_live_like_events_session_created
  ON live_like_events(live_session_id, created_at);
