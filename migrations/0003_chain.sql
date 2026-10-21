-- Solana-shaped chain log + extra room/match fields for Rave Republic
alter table wallets add column if not exists solana_pubkey text not null default '';
alter table wallets add column if not exists linked_wallet text;
alter table wallets add column if not exists token text not null default 'hat';

alter table rooms add column if not exists vault_gc integer not null default 0;
alter table rooms add column if not exists mode text not null default 'normal';
alter table rooms add column if not exists timed_minutes integer;
alter table rooms add column if not exists pubkey text not null default '';

alter table matches add column if not exists payouts jsonb;
alter table matches add column if not exists pot integer not null default 0;
alter table matches add column if not exists house_cut integer not null default 0;
alter table matches add column if not exists cluster_sig text;

create table if not exists chain_txs (
  signature text primary key,
  slot integer not null,
  ix_name text not null,
  program_id text not null,
  mint text not null,
  signer text not null,
  accounts jsonb not null default '[]',
  data jsonb not null default '{}',
  gc_delta integer not null default 0,
  memo text not null default '',
  user_id text,
  room_id text,
  created_at timestamptz not null default now()
);
create index if not exists chain_txs_user_idx on chain_txs (user_id, created_at desc);
create index if not exists chain_txs_slot_idx on chain_txs (slot desc);

insert into wallets (user_id, display_name, gc_balance, solana_pubkey)
values ('protocol', 'Rave Treasury', 0, '')
on conflict (user_id) do nothing;
