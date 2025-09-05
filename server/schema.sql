
-- Users and rating/energy
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id TEXT UNIQUE,
  username TEXT,
  rating_points INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS user_daily_stats (
  user_id INTEGER,
  day TEXT, -- YYYY-MM-DD w.r.t configured tz
  rated_played INTEGER DEFAULT 0,
  PRIMARY KEY (user_id, day),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Energy recharge queue: 1 row per spent energy, "recharge_at" time when it returns
CREATE TABLE IF NOT EXISTS energy_recharges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  recharge_at INTEGER, -- unix seconds
  consumed INTEGER DEFAULT 0, -- marked when energy has been added back
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Matches
CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,               -- short id
  mode TEXT,                         -- rated|casual|friend
  length INTEGER,                    -- 4,5,6
  state TEXT,                        -- waiting|preparing|playing|finished|canceled
  created_at INTEGER DEFAULT (unixepoch()),
  started_at INTEGER,
  finished_at INTEGER,
  first_player_id INTEGER,           -- user id 'me' who goes first
  pending_equalizer_for INTEGER,     -- user id who has the equalizer turn
  player1_id INTEGER,                -- host
  player2_id INTEGER,                -- opponent
  secret1 TEXT,                      -- plaintext for server logic
  secret2 TEXT,
  secret1_hash TEXT,
  secret2_hash TEXT,
  result TEXT,                       -- win:user_id | draw
  reason TEXT,
  FOREIGN KEY (player1_id) REFERENCES users(id),
  FOREIGN KEY (player2_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT,
  player_id INTEGER,
  word TEXT,
  x_count INTEGER,
  y_count INTEGER,
  created_at INTEGER DEFAULT (unixepoch()),
  is_timeout INTEGER DEFAULT 0,
  is_resign INTEGER DEFAULT 0,
  FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
  FOREIGN KEY (player_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_turns_match ON turns(match_id);
CREATE INDEX IF NOT EXISTS idx_matches_state ON matches(state);
