-- Prevent concurrent LIVE payouts for the same owner and host type.
-- This is a database-level guard against simultaneous requests passing the API pre-check.
-- Existing payout records are preserved; if duplicate in-flight records exist, this migration
-- fails safely and must be reconciled before retrying.
CREATE UNIQUE INDEX IF NOT EXISTS idx_live_owner_payouts_one_in_flight
  ON live_owner_payouts(user_id, host_type)
  WHERE status IN ('initiating','pending','otp_required');
