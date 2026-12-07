-- V101 LIVE gifts and wallet ledger foundation.
-- Catalogue values are provisional; gifts remain inactive until commercial terms are approved.
CREATE TABLE IF NOT EXISTS live_gift_wallets (
 account_key TEXT PRIMARY KEY NOT NULL, account_type TEXT NOT NULL CHECK(account_type IN ('user','platform')),
 owner_user_id TEXT REFERENCES app_users(user_id) ON DELETE CASCADE,
 balance_coins INTEGER NOT NULL DEFAULT 0 CHECK(balance_coins>=0), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 CHECK((account_type='user' AND owner_user_id IS NOT NULL) OR (account_type='platform' AND owner_user_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_live_gift_wallet_owner ON live_gift_wallets(owner_user_id) WHERE owner_user_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS live_gift_transactions (
 id TEXT PRIMARY KEY NOT NULL, reference TEXT NOT NULL UNIQUE,
 transaction_type TEXT NOT NULL CHECK(transaction_type IN ('coin_purchase','gift','refund','adjustment','withdrawal')),
 live_session_id TEXT REFERENCES live_sessions(id) ON DELETE SET NULL,
 sender_user_id TEXT REFERENCES app_users(user_id) ON DELETE SET NULL,
 recipient_user_id TEXT REFERENCES app_users(user_id) ON DELETE SET NULL,
 gift_key TEXT, coin_amount INTEGER NOT NULL CHECK(coin_amount>0), created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS live_gift_ledger (
 id TEXT PRIMARY KEY NOT NULL, transaction_id TEXT NOT NULL REFERENCES live_gift_transactions(id) ON DELETE CASCADE,
 account_key TEXT NOT NULL REFERENCES live_gift_wallets(account_key), amount_coins INTEGER NOT NULL CHECK(amount_coins<>0), created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_live_gift_ledger_account_created ON live_gift_ledger(account_key,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_live_gift_transactions_live_created ON live_gift_transactions(live_session_id,created_at DESC);
CREATE TABLE IF NOT EXISTS live_gift_catalog (
 gift_key TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, coin_cost INTEGER NOT NULL CHECK(coin_cost>0),
 animation_key TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 0 CHECK(is_active IN (0,1)), sort_order INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO live_gift_catalog(gift_key,name,coin_cost,animation_key,is_active,sort_order) VALUES
('rose','Rose',10,'rose',0,1),('heart','Heart',20,'heart',0,2),('microphone','Microphone',50,'microphone',0,3),
('diamond','Diamond',100,'diamond',0,4),('crown','Crown',500,'crown',0,5),('superstar','Superstar',1000,'superstar',0,6);
