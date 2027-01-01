-- V101 LIVE payout foundation for artist hosts and Pro listener hosts.
-- Schema only: this migration is NOT applied by this change.
-- Transfers remain disabled until backend routes, tests, and Paystack account eligibility are verified.

CREATE TABLE IF NOT EXISTS live_payout_destinations (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  beneficiary_type TEXT NOT NULL CHECK(beneficiary_type IN ('artist','listener')),
  bank_code TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  account_name TEXT NOT NULL,
  account_last4 TEXT NOT NULL CHECK(length(account_last4)=4),
  paystack_recipient_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
  verified_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id,beneficiary_type,id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_live_payout_one_active_destination
  ON live_payout_destinations(user_id,beneficiary_type)
  WHERE status='active';
CREATE INDEX IF NOT EXISTS idx_live_payout_recipient_code
  ON live_payout_destinations(paystack_recipient_code);

CREATE TABLE IF NOT EXISTS live_payout_requests (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  beneficiary_type TEXT NOT NULL CHECK(beneficiary_type IN ('artist','listener')),
  destination_id TEXT NOT NULL REFERENCES live_payout_destinations(id) ON DELETE RESTRICT,
  amount_ngn INTEGER NOT NULL CHECK(amount_ngn>=50000),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK(currency='NGN'),
  reference TEXT NOT NULL UNIQUE,
  paystack_transfer_code TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK(status IN ('queued','processing','success','failed','reversed','cancelled')),
  failure_reason TEXT,
  requested_at TEXT NOT NULL,
  processed_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_live_payout_requests_user_created
  ON live_payout_requests(user_id,requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_live_payout_requests_status_created
  ON live_payout_requests(status,requested_at);

-- Claims reserve individual earnings rows while a payout is queued/processing.
-- The unique ledger_row_id prevents the same earning from backing two payouts.
CREATE TABLE IF NOT EXISTS live_payout_ledger_claims (
  id TEXT PRIMARY KEY NOT NULL,
  payout_request_id TEXT NOT NULL REFERENCES live_payout_requests(id) ON DELETE CASCADE,
  beneficiary_type TEXT NOT NULL CHECK(beneficiary_type IN ('artist','listener')),
  ledger_row_id TEXT NOT NULL,
  amount_ngn INTEGER NOT NULL CHECK(amount_ngn>0),
  status TEXT NOT NULL DEFAULT 'reserved'
    CHECK(status IN ('reserved','settled','released')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(beneficiary_type,ledger_row_id)
);

CREATE INDEX IF NOT EXISTS idx_live_payout_claims_request
  ON live_payout_ledger_claims(payout_request_id,status);

CREATE TABLE IF NOT EXISTS live_payout_transfer_events (
  id TEXT PRIMARY KEY NOT NULL,
  payout_request_id TEXT NOT NULL REFERENCES live_payout_requests(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  payload_json TEXT,
  received_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_live_payout_events_request
  ON live_payout_transfer_events(payout_request_id,received_at DESC);
