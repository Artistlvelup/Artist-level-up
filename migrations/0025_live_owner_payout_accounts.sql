-- V101 LIVE owner payout destinations and idempotent payout records.
-- Paystack recipient codes are stored; full bank account numbers are never stored.
CREATE TABLE IF NOT EXISTS live_owner_payout_accounts (
  user_id TEXT NOT NULL,
  host_type TEXT NOT NULL CHECK (host_type IN ('artist','listener')),
  recipient_code TEXT NOT NULL,
  bank_code TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  account_name TEXT NOT NULL,
  account_last4 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, host_type),
  UNIQUE (recipient_code)
);
CREATE TABLE IF NOT EXISTS live_owner_payouts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  host_type TEXT NOT NULL CHECK (host_type IN ('artist','listener')),
  amount_ngn INTEGER NOT NULL CHECK (amount_ngn >= 50000),
  currency TEXT NOT NULL DEFAULT 'NGN',
  transfer_reference TEXT NOT NULL UNIQUE,
  transfer_code TEXT,
  recipient_code TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('initiating','pending','success','failed','reversed','otp_required')),
  source_ledger_count INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_live_owner_payouts_user ON live_owner_payouts(user_id,host_type,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_live_owner_payouts_status ON live_owner_payouts(status,updated_at);

-- Each eligible LIVE ledger row can be reserved by at most one payout.
CREATE TABLE IF NOT EXISTS live_owner_payout_items (
  payout_id TEXT NOT NULL REFERENCES live_owner_payouts(id) ON DELETE CASCADE,
  host_type TEXT NOT NULL CHECK (host_type IN ('artist','listener')),
  ledger_entry_id TEXT NOT NULL,
  amount_ngn INTEGER NOT NULL CHECK (amount_ngn > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (host_type, ledger_entry_id)
);
CREATE INDEX IF NOT EXISTS idx_live_owner_payout_items_payout ON live_owner_payout_items(payout_id);
