-- Rave Republic persistent economy (GC wallets, rooms, matches, tx log)
create table if not exists wallets (
  user_id text primary key,
  display_name text not null default 'Player',
  gc_balance integer not null default 0,
  locked_collateral integer not null default 0,
  borrowed_amount integer not null default 0,
  pending_settlement integer not null default 0,
  lifetime_gc integer not null default 0,
  reputation_score integer not null default 0,
  banker_tier integer not null default 0,
  total_games integer not null default 0,
  wins integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists rooms (
  id text primary key,
  creator_id text not null,
  stake_tier text not null,
  player_limit integer not null,
  min_players integer not null default 2,
  status text not null,
  expiry_at timestamptz not null,
  ruleset text not null default 'classic',
  visibility text not null default 'public',
  entry_gc integer not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists rooms_status_idx on rooms (status, created_at desc);

create table if not exists room_seats (
  room_id text not null references rooms(id) on delete cascade,
  user_id text not null,
  is_bot boolean not null default false,
  seat integer not null,
  token text not null,
  name text not null,
  primary key (room_id, user_id)
);
create index if not exists room_seats_user_idx on room_seats (user_id);

create table if not exists matches (
  id text primary key,
  room_id text not null unique references rooms(id) on delete cascade,
  state jsonb not null,
  status text not null,
  winner_id text,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  seq integer not null default 0
);

create table if not exists tx_log (
  id bigserial primary key,
  user_id text not null,
  tx_type text not null,
  amount integer not null,
  before_balance integer not null,
  after_balance integer not null,
  room_id text,
  metadata jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists tx_log_user_idx on tx_log (user_id, created_at desc);
