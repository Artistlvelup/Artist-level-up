-- V101 LIVE gift revenue allocation audit.
-- All values are coin-equivalents at the approved NGN 15 per coin rate.
-- This is accounting only: it does not move money or enable purchases, gifts, or withdrawals.
CREATE TABLE IF NOT EXISTS live_gift_financial_allocations (
  id TEXT PRIMARY KEY NOT NULL,
  transaction_id TEXT NOT NULL UNIQUE REFERENCES live_gift_transactions(id) ON DELETE CASCADE,
  coin_total INTEGER NOT NULL CHECK(coin_total > 0 AND coin_total % 5 = 0),
  amount_ngn INTEGER NOT NULL CHECK(amount_ngn = coin_total * 15),
  artist_coins INTEGER NOT NULL CHECK(artist_coins * 5 = coin_total * 3),
  reserve_coins INTEGER NOT NULL CHECK(reserve_coins * 5 = coin_total),
  owner_coins INTEGER NOT NULL CHECK(owner_coins * 5 = coin_total),
  created_at TEXT NOT NULL,
  CHECK(artist_coins + reserve_coins + owner_coins = coin_total)
);
CREATE INDEX IF NOT EXISTS idx_live_gift_financial_allocations_created
  ON live_gift_financial_allocations(created_at DESC);
