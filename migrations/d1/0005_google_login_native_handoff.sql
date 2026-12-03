ALTER TABLE google_login_oauth_states ADD COLUMN client_type TEXT NOT NULL DEFAULT 'web';
ALTER TABLE google_login_oauth_states ADD COLUMN code_challenge TEXT;

CREATE TABLE IF NOT EXISTS google_login_app_codes (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  code_challenge TEXT NOT NULL,
  email_normalized TEXT NOT NULL,
  display_name TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_google_login_app_codes_expires ON google_login_app_codes(expires_at);
