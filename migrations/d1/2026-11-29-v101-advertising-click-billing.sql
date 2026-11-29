-- V101 general advertising CPC ledger fields.
-- Click charges are recorded in NGN; local fields preserve the viewer-country rate.
ALTER TABLE ad_campaign_events ADD COLUMN country_code TEXT;
ALTER TABLE ad_campaign_events ADD COLUMN local_currency TEXT;
ALTER TABLE ad_campaign_events ADD COLUMN local_price INTEGER;
ALTER TABLE ad_campaign_events ADD COLUMN charge_ngn INTEGER NOT NULL DEFAULT 0 CHECK (charge_ngn >= 0);
CREATE INDEX IF NOT EXISTS idx_ad_campaign_events_billing
  ON ad_campaign_events(campaign_id, event_type, created_at);
