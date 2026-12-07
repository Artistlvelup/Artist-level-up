CREATE TABLE IF NOT EXISTS artist_communities (
 id TEXT PRIMARY KEY NOT NULL,
 artist_id TEXT NOT NULL UNIQUE REFERENCES artists(id) ON DELETE CASCADE,
 title TEXT NOT NULL,
 description TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artist_community_members (
 community_id TEXT NOT NULL REFERENCES artist_communities(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
 role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('artist','member')),
 created_at TEXT NOT NULL,
 PRIMARY KEY (community_id,user_id)
);
CREATE INDEX IF NOT EXISTS idx_artist_community_members_user ON artist_community_members(user_id,created_at DESC);
CREATE TABLE IF NOT EXISTS artist_community_posts (
 id TEXT PRIMARY KEY NOT NULL,
 community_id TEXT NOT NULL REFERENCES artist_communities(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
 body TEXT NOT NULL,
 media_url TEXT,
 media_type TEXT CHECK (media_type IS NULL OR media_type IN ('picture','video')),
 created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artist_community_posts_feed ON artist_community_posts(community_id,created_at DESC);
CREATE TABLE IF NOT EXISTS artist_community_polls (
 id TEXT PRIMARY KEY NOT NULL,
 community_id TEXT NOT NULL REFERENCES artist_communities(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
 question TEXT NOT NULL,
 options_json TEXT NOT NULL,
 ends_at TEXT,
 created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artist_community_votes (
 poll_id TEXT NOT NULL REFERENCES artist_community_polls(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
 option_index INTEGER NOT NULL,
 created_at TEXT NOT NULL,
 PRIMARY KEY (poll_id,user_id)
);
CREATE INDEX IF NOT EXISTS idx_artist_community_polls ON artist_community_polls(community_id,created_at DESC);

CREATE TABLE IF NOT EXISTS artist_community_follows (
 artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
 created_at TEXT NOT NULL,
 PRIMARY KEY (artist_id,user_id)
);
CREATE INDEX IF NOT EXISTS idx_artist_community_follows_user ON artist_community_follows(user_id,created_at DESC);
