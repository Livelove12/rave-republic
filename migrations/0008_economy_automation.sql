-- Real-token accounting only. No bridge from wallets.gc or browser match results.
-- One immutable asset per ledger. A different mint/network needs a separate ledger.
create table if not exists economy_asset_config (
 id integer primary key check (id = 1),
 network text not null check (network in ('devnet','mainnet-beta')),
 mint text not null, escrow_program text not null
);
create table if not exists economy_accounts (
 user_id text primary key,
 available numeric(78,0) not null default 0 check (available >= 0),
 eligible_winnings numeric(78,0) not null default 0 check (eligible_winnings >= 0 and eligible_winnings <= available),
 reserved numeric(78,0) not null default 0 check (reserved >= 0)
);
create table if not exists economy_settlements (
 match_id text primary key, receipt_signature text not null unique,
 source text not null check (source = 'solana-escrow'), winner_id text not null,
 payload jsonb not null, gross numeric(78,0) not null check (gross >= 0),
 fee numeric(78,0) not null check (fee >= 0), payout numeric(78,0) not null check (payout >= 0),
 received_at bigint not null, epoch_start bigint not null,
 check (gross = fee + payout)
);
create table if not exists economy_withdrawals (
 id text primary key, user_id text not null references economy_accounts(user_id), request_id text not null,
 amount numeric(78,0) not null check (amount > 0), destination text not null,
 status text not null check (status in ('queued','dispatching','submitted','confirmed','failed')),
 signature text unique, created_at bigint not null, updated_at bigint not null,
 unique(user_id,request_id)
);
create table if not exists economy_epochs (
 start_at bigint primary key, end_at bigint not null unique,
 revenue numeric(78,0) not null, bank_expenses numeric(78,0) not null,
 allocation jsonb not null
);
create table if not exists economy_pools (
 pool text primary key, amount numeric(78,0) not null default 0 check (amount >= 0)
);
insert into economy_pools(pool) values ('bank'),('mayor'),('community'),('house'),('remainder'),('bank-expenses') on conflict do nothing;
create table if not exists economy_bank_expenses (
 id text primary key, amount numeric(78,0) not null check (amount > 0),
 funded numeric(78,0) not null default 0 check (funded >= 0 and funded <= amount),
 approved_at bigint not null
);
-- Trusted, independently verified card/stake snapshots, NOT browser preview issuance.
-- Administrative writes only; each epoch must be snapshotted before it starts.
create table if not exists economy_reward_snapshots (
 epoch_start bigint primary key,
 configuration_version text not null,
 snapshotted_at bigint not null check (snapshotted_at < epoch_start)
);
create table if not exists economy_reward_entitlements (
 epoch_start bigint not null, card_id text not null, user_id text not null,
 category text not null check (category in ('apex','executive','department','mayor','community')),
 -- Zero means a fixed-supply Bank/Mayor share. Community requires explicit bps.
 share_bps integer not null check (share_bps >= 0 and share_bps <= 10000),
 configuration_version text not null, snapshotted_at bigint not null check (snapshotted_at < epoch_start),
 primary key(epoch_start,card_id)
);
create table if not exists economy_reward_claims (
 id text primary key, epoch_start bigint not null references economy_epochs(start_at),
 card_id text not null, user_id text not null, pool text not null,
 amount numeric(78,0) not null check (amount > 0), collected_at bigint,
 unique(epoch_start,card_id)
);
-- Trusted provisioning only. No prices or features are seeded by this migration.
create table if not exists economy_feature_catalog (
 feature_id text not null, configuration_version text not null,
 price numeric(78,0) not null check (price > 0), enabled boolean not null default false,
 primary key(feature_id,configuration_version)
);
create table if not exists economy_feature_orders (
 id text primary key, user_id text not null references economy_accounts(user_id),
 request_id text not null, feature_id text not null, configuration_version text not null,
 amount numeric(78,0) not null check (amount > 0), destination text not null,
 status text not null check (status in ('queued','dispatching','submitted','confirmed','failed')),
 signature text unique, created_at bigint not null, updated_at bigint not null,
 unique(user_id,request_id),
 foreign key(feature_id,configuration_version) references economy_feature_catalog(feature_id,configuration_version)
);
