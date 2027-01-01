-- V101 LIVE Operations Reserve cash settlement.
-- Verified Paystack payout recipient derived from the already-created WEMA subaccount.
-- Store only the recipient code and masked account identity; never store the full account number.
CREATE TABLE IF NOT EXISTS live_reserve_payout_settings (
  id TEXT PRIMARY KEY NOT NULL CHECK(id='primary'),
  paystack_subaccount_code TEXT NOT NULL,
  paystack_recipient_code TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  account_name TEXT NOT NULL,
  account_last4 TEXT NOT NULL CHECK(length(account_last4)=4),
  verified_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Separate from artist/listener payout infrastructure and prepaid coin checkout.
-- Schema only: do not apply to production without explicit migration approval.

CREATE TABLE IF NOT EXISTS live_reserve_payouts (
  id TEXT PRIMARY KEY NOT NULL,
  reserve_coins INTEGER NOT NULL CHECK(reserve_coins > 0),
  amount_ngn INTEGER NOT NULL CHECK(amount_ngn > 0),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK(currency='NGN'),
  reference TEXT NOT NULL UNIQUE,
  paystack_transfer_code TEXT,
  status TEXT NOT NULL DEFAULT 'initiating'
    CHECK(status IN ('initiating','queued','processing','unknown','success','failed','reversed')),
  failure_reason TEXT,
  requested_at TEXT NOT NULL,
  processed_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_live_reserve_single_active_payout
  ON live_reserve_payouts((1))
  WHERE status IN ('initiating','queued','processing','unknown');

CREATE INDEX IF NOT EXISTS idx_live_reserve_payout_status
  ON live_reserve_payouts(status,requested_at DESC);

CREATE TABLE IF NOT EXISTS live_reserve_payout_events (
  id TEXT PRIMARY KEY NOT NULL,
  payout_id TEXT NOT NULL REFERENCES live_reserve_payouts(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  payload_json TEXT,
  received_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_live_reserve_payout_events_payout
  ON live_reserve_payout_events(payout_id,received_at DESC);
