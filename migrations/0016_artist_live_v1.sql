-- Artist Level Up LIVE V1 foundation.
-- Applied only after the matching Worker routes are reviewed and tested.

CREATE TABLE IF NOT EXISTS live_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  host_user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  room_name TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  cover_url TEXT,
  status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','ended')),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_live_sessions_status_started
  ON live_sessions(status, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_live_sessions_artist_status
  ON live_sessions(artist_id, status);

CREATE TABLE IF NOT EXISTS live_participants (
  id TEXT PRIMARY KEY NOT NULL,
  live_session_id TEXT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('host','viewer')),
  joined_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  left_at TEXT,
  UNIQUE(live_session_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_live_participants_active
  ON live_participants(live_session_id, left_at, last_seen_at);

CREATE TABLE IF NOT EXISTS live_chat_messages (
  id TEXT PRIMARY KEY NOT NULL,
  live_session_id TEXT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
  moderation_status TEXT NOT NULL DEFAULT 'visible'
    CHECK (moderation_status IN ('visible','hidden','removed')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_live_chat_session_created
  ON live_chat_messages(live_session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS live_likes (
  id TEXT PRIMARY KEY NOT NULL,
  live_session_id TEXT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  UNIQUE(live_session_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_live_likes_session
  ON live_likes(live_session_id);
