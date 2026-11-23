-- Internal game-point (GC) ledger.
--
-- `wallets.gc_balance` stays as a read projection so older reads keep working,
-- but it is no longer editable on its own: the projection only moves through
-- `append_game_point_entry()`, in the same statement that appends the immutable
-- ledger entry. The ledger, not the mutable column, is the source of truth.
--
-- Internal game points are non-redeemable practice credit. Nothing here creates
-- a token account, transfer, withdrawal or external balance.

create table if not exists game_point_balances (
  account_id text primary key references wallets(user_id) on delete cascade,
  balance integer not null default 0 check (balance >= 0),
  version bigint not null default 0 check (version >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists game_point_entries (
  id bigserial primary key,
  account_id text not null references game_point_balances(account_id) on delete restrict,
  seq bigint not null check (seq > 0),
  kind text not null check (kind in ('credit', 'debit', 'adjustment')),
  amount integer not null check (amount > 0),
  delta integer not null check (delta <> 0),
  balance_before integer not null check (balance_before >= 0),
  balance_after integer not null check (balance_after >= 0),
  description text not null check (char_length(btrim(description)) between 1 and 240),
  source text not null check (char_length(source) between 1 and 64),
  idempotency_key text check (idempotency_key is null or char_length(idempotency_key) between 1 and 200),
  room_id text,
  match_id text,
  event_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint game_point_entries_amount_matches_delta check (amount = abs(delta)),
  constraint game_point_entries_kind_matches_sign check (
    (kind = 'credit' and delta > 0)
    or (kind = 'debit' and delta < 0)
    or kind = 'adjustment'
  ),
  unique (account_id, seq)
);

create index if not exists game_point_entries_account_idx
  on game_point_entries (account_id, id desc);
create index if not exists game_point_entries_room_idx
  on game_point_entries (room_id) where room_id is not null;
create index if not exists game_point_entries_match_idx
  on game_point_entries (match_id) where match_id is not null;
create unique index if not exists game_point_entries_idempotency_idx
  on game_point_entries (account_id, idempotency_key) where idempotency_key is not null;

-- History is append-only even if an application query tries to rewrite it.
create or replace function prevent_game_point_history_mutation() returns trigger as $$
begin
  raise exception 'Game point history is append-only';
end;
$$ language plpgsql;

do $$ begin
  if not exists (select 1 from pg_trigger where tgname = 'game_point_entries_append_only') then
    create trigger game_point_entries_append_only before update or delete on game_point_entries
      for each row execute function prevent_game_point_history_mutation();
  end if;
end $$;

-- Balances move only through the ledger function below (checked with a
-- transaction-local flag so a stray `update` cannot create an untracked change).
create or replace function guard_game_point_balance_write() returns trigger as $$
begin
  if current_setting('rave.game_point_write', true) is distinct from 'on' then
    raise exception 'Game point balances are maintained by the ledger';
  end if;
  return new;
end;
$$ language plpgsql;

create or replace function guard_game_point_wallet_balance() returns trigger as $$
begin
  if new.gc_balance is distinct from old.gc_balance
     and current_setting('rave.game_point_write', true) is distinct from 'on' then
    raise exception 'Game point balances are maintained by the ledger';
  end if;
  return new;
end;
$$ language plpgsql;

do $$ begin
  if not exists (select 1 from pg_trigger where tgname = 'game_point_balances_guard') then
    create trigger game_point_balances_guard before update or delete on game_point_balances
      for each row execute function guard_game_point_balance_write();
  end if;
  if not exists (select 1 from pg_trigger where tgname = 'game_point_wallet_guard') then
    create trigger game_point_wallet_guard before update on wallets
      for each row execute function guard_game_point_wallet_balance();
  end if;
end $$;

/**
 * Append one auditable balance change.
 *
 * Callers pass the signed delta; `amount` is stored as its absolute value and
 * `kind` records whether the player was credited, debited or adjusted. The
 * balance row is locked for the whole statement, so concurrent appends queue
 * instead of losing updates. A duplicate `idempotency_key` with the same
 * payload returns the original entry instead of applying the change twice; the
 * same key with a different payload is rejected.
 */
create or replace function append_game_point_entry(
  p_account_id text,
  p_kind text,
  p_delta integer,
  p_description text,
  p_source text,
  p_idempotency_key text default null,
  p_room_id text default null,
  p_match_id text default null,
  p_event_id text default null,
  p_metadata jsonb default '{}'::jsonb
) returns game_point_entries
language plpgsql
as $$
declare
  v_entry game_point_entries;
  v_balance integer;
  v_version bigint;
  v_after integer;
begin
  if p_delta is null or p_delta = 0 then
    raise exception 'Game point entry must change the balance';
  end if;
  if p_kind not in ('credit', 'debit', 'adjustment') then
    raise exception 'Invalid game point entry kind';
  end if;
  if (p_kind = 'credit' and p_delta < 0) or (p_kind = 'debit' and p_delta > 0) then
    raise exception 'Game point entry kind does not match its sign';
  end if;
  if p_description is null or btrim(p_description) = '' then
    raise exception 'Game point entry needs a description';
  end if;
  if p_source is null or btrim(p_source) = '' then
    raise exception 'Game point entry needs a source';
  end if;

  if p_idempotency_key is not null then
    select * into v_entry
      from game_point_entries
     where account_id = p_account_id and idempotency_key = p_idempotency_key;
    if found then
      if v_entry.delta <> p_delta or v_entry.kind <> p_kind then
        raise exception 'Game point idempotency conflict';
      end if;
      return v_entry;
    end if;
  end if;

  insert into game_point_balances (account_id, balance, version)
  select user_id, gc_balance, 0 from wallets where user_id = p_account_id
  on conflict (account_id) do nothing;

  select balance, version into v_balance, v_version
    from game_point_balances where account_id = p_account_id for update;
  if not found then
    raise exception 'Unknown game point account';
  end if;

  -- A concurrent request may have appended the same idempotent operation while
  -- this one waited on the row lock; re-check before moving the balance.
  if p_idempotency_key is not null then
    select * into v_entry
      from game_point_entries
     where account_id = p_account_id and idempotency_key = p_idempotency_key;
    if found then
      if v_entry.delta <> p_delta or v_entry.kind <> p_kind then
        raise exception 'Game point idempotency conflict';
      end if;
      return v_entry;
    end if;
  end if;

  v_after := v_balance + p_delta;
  if v_after < 0 then
    raise exception 'Insufficient game points';
  end if;

  perform set_config('rave.game_point_write', 'on', true);

  insert into game_point_entries (
    account_id, seq, kind, amount, delta, balance_before, balance_after,
    description, source, idempotency_key, room_id, match_id, event_id, metadata
  ) values (
    p_account_id, v_version + 1, p_kind, abs(p_delta), p_delta, v_balance, v_after,
    btrim(p_description), btrim(p_source), p_idempotency_key, p_room_id, p_match_id,
    p_event_id, coalesce(p_metadata, '{}'::jsonb)
  ) returning * into v_entry;

  update game_point_balances
     set balance = v_after, version = v_version + 1, updated_at = now()
   where account_id = p_account_id;

  -- Projection only; the ledger entry above is authoritative.
  update wallets set gc_balance = v_after where user_id = p_account_id;

  return v_entry;
end;
$$;

-- New wallets get exactly one opening ledger entry, so an account can never
-- start with points that have no matching transaction.
create or replace function seed_game_point_account() returns trigger as $$
begin
  insert into game_point_balances (account_id, balance, version, updated_at)
  values (new.user_id, new.gc_balance, case when new.gc_balance > 0 then 1 else 0 end, now())
  on conflict (account_id) do nothing;

  if new.gc_balance > 0 then
    insert into game_point_entries (
      account_id, seq, kind, amount, delta, balance_before, balance_after,
      description, source, idempotency_key
    ) values (
      new.user_id, 1, 'credit', new.gc_balance, new.gc_balance, 0, new.gc_balance,
      'Opening game point balance', 'wallet_insert', 'wallet:opening:' || new.user_id
    ) on conflict (account_id, seq) do nothing;
  end if;

  return new;
end;
$$ language plpgsql;

do $$ begin
  if not exists (select 1 from pg_trigger where tgname = 'wallets_seed_game_point_account') then
    create trigger wallets_seed_game_point_account after insert on wallets
      for each row execute function seed_game_point_account();
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Backfill existing players.
-- ---------------------------------------------------------------------------
-- The guard triggers are dropped for this one transaction so the historical
-- import can set derived totals directly; no other writer can observe the gap
-- because migrations run in a single transaction.
drop trigger if exists game_point_balances_guard on game_point_balances;
drop trigger if exists game_point_wallet_guard on wallets;

insert into game_point_balances (account_id, balance, version)
select user_id, gc_balance, 0 from wallets
on conflict (account_id) do nothing;

-- Import the legacy tx_log as read-only history. Deltas come from the recorded
-- before/after balances, because legacy `amount` was the operation size (a GM
-- lock stored a positive amount while the balance went down).
insert into game_point_entries (
  account_id, seq, kind, amount, delta, balance_before, balance_after,
  description, source, idempotency_key, room_id, metadata, created_at
)
select
  s.user_id,
  s.rn,
  case when s.d > 0 then 'credit' else 'debit' end,
  abs(s.d),
  s.d,
  s.before_balance,
  s.after_balance,
  'Legacy ' || s.tx_type,
  'legacy',
  'legacy:tx:' || s.id,
  s.room_id,
  jsonb_build_object('legacy', true, 'txType', s.tx_type, 'legacyAmount', s.amount),
  s.created_at
from (
  select
    t.*,
    row_number() over (partition by t.user_id order by t.created_at, t.id) as rn,
    (t.after_balance - t.before_balance) as d
  from tx_log t
) s
where s.d <> 0
  and exists (select 1 from game_point_balances b where b.account_id = s.user_id)
  and not exists (select 1 from game_point_entries e where e.account_id = s.user_id)
on conflict (account_id, seq) do nothing;

-- Continue after the imported history.
update game_point_balances b
   set version = coalesce((select max(e.seq) from game_point_entries e where e.account_id = b.account_id), 0),
       balance = coalesce((select sum(e.delta) from game_point_entries e where e.account_id = b.account_id), 0);

-- The legacy wallet balance is what players currently see; reconcile the
-- ledger to it once, with an explicit adjustment entry rather than a silent
-- overwrite.
do $$
declare
  r record;
begin
  for r in
    select b.account_id, b.balance as ledger_balance, w.gc_balance as wallet_balance
      from game_point_balances b
      join wallets w on w.user_id = b.account_id
     where b.balance <> w.gc_balance
  loop
    perform append_game_point_entry(
      r.account_id,
      'adjustment',
      r.wallet_balance - r.ledger_balance,
      'Reconcile with legacy wallet balance',
      'migration',
      'migration:reconcile:' || r.account_id
    );
  end loop;
end $$;

do $$ begin
  if not exists (select 1 from pg_trigger where tgname = 'game_point_balances_guard') then
    create trigger game_point_balances_guard before update or delete on game_point_balances
      for each row execute function guard_game_point_balance_write();
  end if;
  if not exists (select 1 from pg_trigger where tgname = 'game_point_wallet_guard') then
    create trigger game_point_wallet_guard before update on wallets
      for each row execute function guard_game_point_wallet_balance();
  end if;
end $$;
