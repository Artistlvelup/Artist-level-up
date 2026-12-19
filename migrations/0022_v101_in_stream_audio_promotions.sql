-- V101 in-stream artist audio promotions.
-- Campaign audio is stored in the existing private distribution R2 bucket;
-- only approved, funded campaigns may be returned to listeners.
CREATE TABLE IF NOT EXISTS audio_promo_campaigns (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  intro_audio_key TEXT NOT NULL,
  hook_start_seconds REAL NOT NULL DEFAULT 0 CHECK (hook_start_seconds >= 0),
  hook_end_seconds REAL NOT NULL CHECK (hook_end_seconds > hook_start_seconds),
  hook_duration_seconds REAL NOT NULL CHECK (hook_duration_seconds BETWEEN 5 AND 10),
  budget_ngn INTEGER NOT NULL DEFAULT 0 CHECK (budget_ngn >= 0),
  spent_ngn INTEGER NOT NULL DEFAULT 0 CHECK (spent_ngn >= 0 AND spent_ngn <= budget_ngn),
  status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (status IN ('pending_payment','pending_review','approved','active','paused','completed','rejected','cancelled')),
  review_note TEXT,
  starts_at TEXT,
  ends_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (hook_end_seconds - hook_start_seconds BETWEEN 5 AND 10)
);

CREATE INDEX IF NOT EXISTS idx_audio_promo_delivery
  ON audio_promo_campaigns(status, starts_at, ends_at, created_at);

CREATE INDEX IF NOT EXISTS idx_audio_promo_artist
  ON audio_promo_campaigns(user_id, created_at);

CREATE TABLE IF NOT EXISTS audio_promo_events (
  id TEXT PRIMARY KEY NOT NULL,
  campaign_id TEXT NOT NULL REFERENCES audio_promo_campaigns(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL
    CHECK (event_type IN ('impression','intro_started','hook_completed','completed','click')),
  visitor_hash TEXT,
  placement TEXT NOT NULL DEFAULT 'music_player',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audio_promo_events_campaign
  ON audio_promo_events(campaign_id, event_type, created_at);

CREATE INDEX IF NOT EXISTS idx_audio_promo_events_visitor
  ON audio_promo_events(campaign_id, visitor_hash, event_type, created_at);

-- Dedicated payment ledger: ad_campaign_payments belongs to ad_campaigns.
CREATE TABLE IF NOT EXISTS audio_promo_payments (
  id TEXT PRIMARY KEY NOT NULL,
  campaign_id TEXT NOT NULL REFERENCES audio_promo_campaigns(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'paystack',
  reference TEXT NOT NULL UNIQUE,
  amount_ngn INTEGER NOT NULL CHECK (amount_ngn > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed','refunded')),
  provider_payload TEXT,
  authorization_url TEXT,
  paid_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audio_promo_payments_campaign ON audio_promo_payments(campaign_id,status,created_at);
