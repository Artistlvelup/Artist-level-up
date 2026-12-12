-- V101 LIVE revenue policy update.
-- Preserve historical 60/20/20 allocations as legacy records; apply 40/20/40 only to newly eligible gifts.
-- Ineligible artists receive 0%; ALU receives 20% reserve + 80% main account.
CREATE TABLE live_gift_financial_allocations_v2 (
  id TEXT PRIMARY KEY NOT NULL,
  transaction_id TEXT NOT NULL UNIQUE REFERENCES live_gift_transactions(id) ON DELETE CASCADE,
  coin_total INTEGER NOT NULL CHECK(coin_total > 0 AND coin_total % 5 = 0),
  amount_ngn INTEGER NOT NULL CHECK(amount_ngn = coin_total * 15),
  artist_coins INTEGER NOT NULL CHECK(artist_coins >= 0),
  reserve_coins INTEGER NOT NULL CHECK(reserve_coins * 5 = coin_total),
  owner_coins INTEGER NOT NULL CHECK(owner_coins >= 0),
  eligibility_status TEXT NOT NULL CHECK(eligibility_status IN ('legacy','eligible','ineligible')),
  created_at TEXT NOT NULL,
  CHECK(artist_coins + reserve_coins + owner_coins = coin_total),
  CHECK(
    (eligibility_status='legacy' AND artist_coins*5=coin_total*3 AND owner_coins*5=coin_total) OR
    (eligibility_status='eligible' AND artist_coins*5=coin_total*2 AND owner_coins*5=coin_total*2) OR
    (eligibility_status='ineligible' AND artist_coins=0 AND owner_coins*5=coin_total*4)
  )
);
INSERT INTO live_gift_financial_allocations_v2
  (id,transaction_id,coin_total,amount_ngn,artist_coins,reserve_coins,owner_coins,eligibility_status,created_at)
SELECT id,transaction_id,coin_total,amount_ngn,artist_coins,reserve_coins,owner_coins,'legacy',created_at
FROM live_gift_financial_allocations;
DROP TABLE live_gift_financial_allocations;
ALTER TABLE live_gift_financial_allocations_v2 RENAME TO live_gift_financial_allocations;
CREATE INDEX IF NOT EXISTS idx_live_gift_financial_allocations_created
  ON live_gift_financial_allocations(created_at DESC);
