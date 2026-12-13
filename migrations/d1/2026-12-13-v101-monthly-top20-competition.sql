-- V101 Monthly Top 20 competition and real platform artist follows
-- Qualification score is the product of qualified monthly streams and platform followers.
-- Both metrics must be greater than zero; no percentage weighting is used.

CREATE TABLE IF NOT EXISTS artist_follows (
  artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (artist_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_artist_follows_artist ON artist_follows(artist_id);
CREATE INDEX IF NOT EXISTS idx_artist_follows_user ON artist_follows(user_id);

CREATE TABLE IF NOT EXISTS monthly_artist_competitions (
  month_key TEXT PRIMARY KEY NOT NULL,
  qualification_start TEXT NOT NULL,
  qualification_end TEXT NOT NULL,
  voting_start TEXT,
  voting_end TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'qualifying' CHECK(status IN ('qualifying','voting','closed')),
  top20_frozen_at TEXT,
  closed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS monthly_artist_competition_candidates (
  month_key TEXT NOT NULL REFERENCES monthly_artist_competitions(month_key) ON DELETE CASCADE,
  artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  artist_name_snapshot TEXT NOT NULL,
  avatar_url_snapshot TEXT,
  qualified_streams INTEGER NOT NULL CHECK(qualified_streams >= 0),
  follower_count INTEGER NOT NULL CHECK(follower_count >= 0),
  qualification_score INTEGER NOT NULL CHECK(qualification_score >= 0),
  qualification_rank INTEGER NOT NULL CHECK(qualification_rank BETWEEN 1 AND 20),
  featured_song_title TEXT,
  PRIMARY KEY(month_key, artist_id),
  UNIQUE(month_key, qualification_rank)
);
CREATE INDEX IF NOT EXISTS idx_monthly_top20_candidates_rank ON monthly_artist_competition_candidates(month_key, qualification_rank);

CREATE TABLE IF NOT EXISTS monthly_artist_competition_votes (
  id TEXT PRIMARY KEY NOT NULL,
  month_key TEXT NOT NULL REFERENCES monthly_artist_competitions(month_key) ON DELETE CASCADE,
  artist_id TEXT NOT NULL,
  voter_user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  request_key TEXT NOT NULL UNIQUE,
  coins_spent INTEGER NOT NULL DEFAULT 25 CHECK(coins_spent = 25),
  debit_applied INTEGER NOT NULL DEFAULT 0 CHECK(debit_applied IN (0,1)),
  created_at TEXT NOT NULL,
  FOREIGN KEY(month_key, artist_id) REFERENCES monthly_artist_competition_candidates(month_key, artist_id)
);
CREATE INDEX IF NOT EXISTS idx_monthly_top20_votes_artist ON monthly_artist_competition_votes(month_key, artist_id);
CREATE INDEX IF NOT EXISTS idx_monthly_top20_votes_voter ON monthly_artist_competition_votes(month_key, voter_user_id);

CREATE TABLE IF NOT EXISTS monthly_competition_coin_ledger (
  id TEXT PRIMARY KEY NOT NULL,
  vote_id TEXT NOT NULL UNIQUE REFERENCES monthly_artist_competition_votes(id) ON DELETE CASCADE,
  month_key TEXT NOT NULL,
  voter_user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  artist_id TEXT NOT NULL,
  coins_spent INTEGER NOT NULL CHECK(coins_spent = 25),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_monthly_competition_coin_ledger_month ON monthly_competition_coin_ledger(month_key);
