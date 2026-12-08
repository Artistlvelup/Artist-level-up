-- V101 LIVE coin purchase orders.
-- Coins are credited only after a signed Paystack success webhook is independently verified.
-- No client-facing wallet credit or external coin import endpoint is provided.
CREATE TABLE IF NOT EXISTS live_coin_purchase_orders (
  id TEXT PRIMARY KEY NOT NULL,
  reference TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  amount_ngn INTEGER NOT NULL CHECK(amount_ngn > 0),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK(currency = 'NGN'),
  coin_amount INTEGER NOT NULL CHECK(coin_amount > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','failed','cancelled')),
  provider_transaction_id TEXT,
  created_at TEXT NOT NULL,
  paid_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_live_coin_purchase_provider_tx
  ON live_coin_purchase_orders(provider_transaction_id)
  WHERE provider_transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_live_coin_purchase_user_created
  ON live_coin_purchase_orders(user_id, created_at DESC);
