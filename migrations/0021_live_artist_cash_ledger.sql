-- V101 artist cash earnings from LIVE gifts only.
-- Does not enable withdrawals or move real money.
CREATE TABLE IF NOT EXISTS live_artist_cash_ledger (
  id TEXT PRIMARY KEY NOT NULL,
  transaction_id TEXT NOT NULL UNIQUE REFERENCES live_gift_transactions(id) ON DELETE CASCADE,
  artist_user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  amount_ngn INTEGER NOT NULL CHECK(amount_ngn > 0),
  coin_equivalent INTEGER NOT NULL CHECK(coin_equivalent > 0),
  status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('pending','available','withdrawn','reversed')),
  created_at TEXT NOT NULL,
  CHECK(amount_ngn = coin_equivalent * 15)
);
CREATE INDEX IF NOT EXISTS idx_live_artist_cash_ledger_user_created
  ON live_artist_cash_ledger(artist_user_id, created_at DESC);
