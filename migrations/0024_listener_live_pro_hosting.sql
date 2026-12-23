-- V101 listener-hosted LIVE support.
-- Listener hosting is isolated from artist records and artist eligibility.
-- All verified listeners may host; Pro status determines gift rewards, not hosting access.

CREATE TABLE IF NOT EXISTS listener_live_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  host_user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  room_name TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  cover_url TEXT,
  status TEXT NOT NULL DEFAULT 'live' CHECK(status IN ('live','ended')),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_listener_live_sessions_status_started
  ON listener_live_sessions(status, started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_listener_live_one_active_host
  ON listener_live_sessions(host_user_id) WHERE status='live';

CREATE TABLE IF NOT EXISTS listener_live_participants (
  id TEXT PRIMARY KEY NOT NULL,
  listener_live_session_id TEXT NOT NULL REFERENCES listener_live_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('host','viewer')),
  joined_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  left_at TEXT,
  UNIQUE(listener_live_session_id,user_id)
);
CREATE INDEX IF NOT EXISTS idx_listener_live_participants_active
  ON listener_live_participants(listener_live_session_id,left_at,last_seen_at);

CREATE TABLE IF NOT EXISTS listener_live_chat_messages (
  id TEXT PRIMARY KEY NOT NULL,
  listener_live_session_id TEXT NOT NULL REFERENCES listener_live_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  message TEXT NOT NULL CHECK(length(message) BETWEEN 1 AND 500),
  moderation_status TEXT NOT NULL DEFAULT 'visible'
    CHECK(moderation_status IN ('visible','hidden','removed')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_listener_live_chat_created
  ON listener_live_chat_messages(listener_live_session_id,created_at DESC);

CREATE TABLE IF NOT EXISTS listener_live_like_events (
  id TEXT PRIMARY KEY NOT NULL,
  listener_live_session_id TEXT NOT NULL REFERENCES listener_live_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_listener_live_likes_session
  ON listener_live_like_events(listener_live_session_id,created_at DESC);

ALTER TABLE live_gift_transactions
  ADD COLUMN listener_live_session_id TEXT
  REFERENCES listener_live_sessions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_live_gift_transactions_listener_live
  ON live_gift_transactions(listener_live_session_id,created_at DESC);

CREATE TABLE IF NOT EXISTS live_listener_cash_ledger (
  id TEXT PRIMARY KEY NOT NULL,
  transaction_id TEXT NOT NULL UNIQUE REFERENCES live_gift_transactions(id) ON DELETE CASCADE,
  listener_user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  amount_ngn INTEGER NOT NULL CHECK(amount_ngn > 0),
  coin_equivalent INTEGER NOT NULL CHECK(coin_equivalent > 0),
  status TEXT NOT NULL DEFAULT 'available'
    CHECK(status IN ('pending','available','withdrawn','reversed')),
  created_at TEXT NOT NULL,
  CHECK(amount_ngn=coin_equivalent*15)
);
CREATE INDEX IF NOT EXISTS idx_live_listener_cash_user_created
  ON live_listener_cash_ledger(listener_user_id,created_at DESC);

CREATE TABLE IF NOT EXISTS live_listener_gift_financial_allocations (
  id TEXT PRIMARY KEY NOT NULL,
  transaction_id TEXT NOT NULL UNIQUE REFERENCES live_gift_transactions(id) ON DELETE CASCADE,
  coin_total INTEGER NOT NULL CHECK(coin_total>0 AND coin_total%5=0),
  amount_ngn INTEGER NOT NULL CHECK(amount_ngn=coin_total*15),
  listener_coins INTEGER NOT NULL CHECK(listener_coins IN (0,coin_total/5)),
  reserve_coins INTEGER NOT NULL CHECK(reserve_coins IN (0,coin_total/5)),
  owner_coins INTEGER NOT NULL CHECK(owner_coins IN (coin_total,coin_total*3/5)),
  created_at TEXT NOT NULL,
  CHECK(
    (listener_coins=coin_total/5 AND reserve_coins=coin_total/5 AND owner_coins=coin_total*3/5)
    OR
    (listener_coins=0 AND reserve_coins=0 AND owner_coins=coin_total)
  )
);
CREATE INDEX IF NOT EXISTS idx_live_listener_allocations_created
  ON live_listener_gift_financial_allocations(created_at DESC);
