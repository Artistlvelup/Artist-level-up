-- V101: retain the artist's music ownership/permission declaration for every submitted song.
CREATE TABLE IF NOT EXISTS song_upload_rights_declarations (
  id TEXT PRIMARY KEY NOT NULL,
  song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  statement_version TEXT NOT NULL,
  statement_text TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_song_upload_rights_user
  ON song_upload_rights_declarations(user_id, accepted_at);

CREATE INDEX IF NOT EXISTS idx_song_upload_rights_artist
  ON song_upload_rights_declarations(artist_id, accepted_at);
