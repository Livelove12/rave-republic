-- Public, no-account practice room directory. Never stores wallets or funds.
CREATE TABLE IF NOT EXISTS public_practice_rooms (
  code TEXT PRIMARY KEY,
  host_key_hash TEXT NOT NULL,
  host_name TEXT NOT NULL,
  player_limit INTEGER NOT NULL CHECK (player_limit BETWEEN 2 AND 5),
  occupied INTEGER NOT NULL CHECK (occupied BETWEEN 0 AND 5),
  status TEXT NOT NULL CHECK (status IN ('open', 'playing', 'closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS public_practice_rooms_active ON public_practice_rooms (last_seen DESC);
