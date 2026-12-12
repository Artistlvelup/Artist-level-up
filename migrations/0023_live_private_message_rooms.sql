-- V101 private artist-audience messaging rooms for LIVE.
CREATE TABLE IF NOT EXISTS live_private_message_rooms (
 id TEXT PRIMARY KEY NOT NULL,
 live_session_id TEXT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
 artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
 artist_user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
 audience_user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
 status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(live_session_id,audience_user_id),
 CHECK(artist_user_id<>audience_user_id)
);
CREATE INDEX IF NOT EXISTS idx_live_private_rooms_artist_updated ON live_private_message_rooms(artist_user_id,status,updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_live_private_rooms_audience_updated ON live_private_message_rooms(audience_user_id,updated_at DESC);
CREATE TABLE IF NOT EXISTS live_private_messages (
 id TEXT PRIMARY KEY NOT NULL,
 room_id TEXT NOT NULL REFERENCES live_private_message_rooms(id) ON DELETE CASCADE,
 sender_user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
 message TEXT NOT NULL CHECK(length(message) BETWEEN 1 AND 2000),
 created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_live_private_messages_room_created ON live_private_messages(room_id,created_at DESC);
