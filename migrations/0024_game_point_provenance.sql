-- Internal GC only. Lots describe accounting origin, never external ownership
-- or eligibility for staking, token rewards, withdrawals or financial products.
create table if not exists game_point_transfers (
  id uuid primary key default gen_random_uuid(),
  sender_id text not null references wallets(user_id),
  recipient_id text not null references wallets(user_id),
  amount integer not null check (amount > 0),
  idempotency_key text not null check (length(btrim(idempotency_key)) between 1 and 160),
  description text not null check (length(btrim(description)) between 1 and 240),
  game_id text,
  room_id text,
  match_id text,
  event_id text,
  created_at timestamptz not null default now(),
  check (sender_id <> recipient_id),
  unique(sender_id, idempotency_key)
);

-- Sidecar records preserve the original immutable ledger, including legacy IDs,
-- references, descriptions and timestamps. Unknown history stays explicitly unknown.
create table if not exists game_point_provenance (
  entry_id bigint primary key references game_point_entries(id),
  classification text not null check (classification in
    ('promotional','game_earned','match_settlement','administrative_adjustment',
     'internal_transfer','game_spend','legacy_unknown')),
  original_reference text not null check (length(btrim(original_reference)) between 1 and 200),
  source_type text not null check (source_type in ('player','system')),
  source_id text not null check (length(btrim(source_id)) > 0),
  destination_type text not null check (destination_type in ('player','system')),
  destination_id text not null check (length(btrim(destination_id)) > 0),
  originating_player_id text references wallets(user_id),
  game_id text,
  transfer_id uuid references game_point_transfers(id),
  direction text not null check (direction in ('in','out')),
  check ((classification = 'internal_transfer') = (transfer_id is not null)),
  unique(transfer_id, direction)
);

create table if not exists game_point_lots (
  id bigserial primary key,
  account_id text not null references wallets(user_id),
  credit_entry_id bigint not null references game_point_entries(id),
  root_entry_id bigint not null references game_point_entries(id),
  parent_consumption_id bigint unique,
  amount integer not null check (amount > 0)
);
create index if not exists game_point_lots_account_idx on game_point_lots(account_id,id);
create index if not exists game_point_lots_credit_idx on game_point_lots(credit_entry_id);
create table if not exists game_point_consumptions (
  id bigserial primary key,
  debit_entry_id bigint not null references game_point_entries(id),
  lot_id bigint not null references game_point_lots(id),
  amount integer not null check (amount > 0),
  unique(debit_entry_id,lot_id)
);
create index if not exists game_point_consumptions_lot_idx on game_point_consumptions(lot_id);
do $$ begin
  if not exists (select 1 from pg_constraint where conname='game_point_lots_parent_fk') then
    alter table game_point_lots add constraint game_point_lots_parent_fk
      foreign key(parent_consumption_id) references game_point_consumptions(id);
  end if;
end $$;

create or replace function record_game_point_provenance(e game_point_entries)
returns void language plpgsql as $$
declare
  category text;
  t game_point_transfers;
  l record;
  needed integer;
  taken integer;
  peer text;
  v_prev_write text;
begin
  if exists(select 1 from game_point_provenance where entry_id=e.id) then return; end if;
  v_prev_write := current_setting('rave.game_point_write', true);
  perform set_config('rave.game_point_write', 'on', true);
  begin
  if (select coalesce(sum(lot.amount-coalesce((select sum(c.amount) from game_point_consumptions c where c.lot_id=lot.id),0)),0)
      from game_point_lots lot where lot.account_id=e.account_id) <> e.balance_before then
    raise exception 'Inconsistent game point provenance balance';
  end if;
  if e.source = 'internal_transfer' then
    select * into t from game_point_transfers where id=(e.metadata->>'_gp_transfer_id')::uuid;
    if not found then
      raise exception 'Inconsistent game point transfer';
    end if;
    if e.account_id is distinct from (case when e.delta < 0 then t.sender_id else t.recipient_id end)
      or abs(e.delta) <> t.amount
      or e.kind is distinct from (case when e.delta < 0 then 'debit' else 'credit' end)
      or e.description <> t.description
      or e.idempotency_key is distinct from ('transfer:'||t.id||(case when e.delta < 0 then ':out' else ':in' end))
      or row(e.room_id,e.match_id,e.event_id) is distinct from row(t.room_id,t.match_id,t.event_id) then
      raise exception 'Inconsistent game point transfer';
    end if;
    insert into game_point_provenance values
      (e.id,'internal_transfer',t.idempotency_key,'player',t.sender_id,'player',t.recipient_id,
       t.sender_id,t.game_id,t.id,case when e.delta < 0 then 'out' else 'in' end);
  else
    if e.metadata ? '_gp_transfer_id' then raise exception 'Invalid game point transfer reference'; end if;
    category := coalesce(e.metadata->>'_gp_classification',case
      when e.source in ('legacy','migration') then 'legacy_unknown'
      when e.kind='adjustment' then 'administrative_adjustment'
      when e.source in ('wallet_initialization','wallet_insert','promotion') then 'promotional'
      when e.source in ('match_payout','room_refund','room_expiry') then 'match_settlement'
      when e.source='game_reward' then 'game_earned'
      when e.source in ('room_entry','advance_settlement','house_fee') then 'game_spend'
      else 'legacy_unknown' end);
    if category='internal_transfer' then raise exception 'Transfers require paired entries'; end if;
    peer := coalesce(e.event_id,e.match_id,e.room_id,e.source);
    insert into game_point_provenance values (
      e.id,category,coalesce(e.metadata->>'_gp_original_reference',e.idempotency_key),
      case when e.delta > 0 then 'system' else 'player' end,
      case when e.delta > 0 then peer else e.account_id end,
      case when e.delta > 0 then 'player' else 'system' end,
      case when e.delta > 0 then e.account_id else peer end,
      coalesce(e.metadata->>'_gp_originating_player_id',case when e.delta < 0 then e.account_id end),
      e.metadata->>'_gp_game_id',null,case when e.delta > 0 then 'in' else 'out' end
    );
  end if;

  if e.delta > 0 then
    if t.id is null then
      insert into game_point_lots(account_id,credit_entry_id,root_entry_id,amount)
        values(e.account_id,e.id,e.id,e.delta);
    else
      -- Each consumed lot becomes a child lot. Existing recipient lots are untouched.
      insert into game_point_lots(account_id,credit_entry_id,root_entry_id,parent_consumption_id,amount)
        select e.account_id,e.id,lot.root_entry_id,c.id,c.amount
        from game_point_provenance p join game_point_consumptions c on c.debit_entry_id=p.entry_id
        join game_point_lots lot on lot.id=c.lot_id
        where p.transfer_id=t.id and p.direction='out';
      if (select coalesce(sum(amount),0) from game_point_lots where credit_entry_id=e.id) <> e.delta then
        raise exception 'Inconsistent game point transfer lineage';
      end if;
    end if;
  else
    needed := -e.delta;
    -- Deterministic FIFO is an accounting convention, not an eligibility rule.
    -- append_game_point_entry holds the wallet lock before this trigger runs.
    for l in select lot.id,lot.amount-coalesce((select sum(c.amount) from game_point_consumptions c
      where c.lot_id=lot.id),0) as remaining from game_point_lots lot
      where lot.account_id=e.account_id order by lot.id
    loop
      if l.remaining < 0 then raise exception 'Inconsistent game point lot'; end if;
      taken := least(needed,l.remaining);
      if taken > 0 then
        insert into game_point_consumptions(debit_entry_id,lot_id,amount) values(e.id,l.id,taken);
        needed := needed-taken;
      end if;
      exit when needed=0;
    end loop;
    if needed <> 0 then raise exception 'Insufficient game point provenance'; end if;
  end if;
  exception when others then
    perform set_config('rave.game_point_write', coalesce(v_prev_write, ''), true);
    raise;
  end;
  perform set_config('rave.game_point_write', coalesce(v_prev_write, ''), true);
end $$;

-- Ordered replay creates provenance without rewriting a single original entry.
-- The migrator runs the file in one transaction; lock writers during backfill.
lock table wallets,game_point_balances,game_point_entries in share row exclusive mode;
do $$ declare e game_point_entries; begin
  for e in select * from game_point_entries order by id loop
    perform record_game_point_provenance(e);
  end loop;
end $$;

create or replace function on_game_point_entry_provenance() returns trigger language plpgsql as $$
begin perform record_game_point_provenance(new); return new; end $$;
drop trigger if exists game_point_entry_provenance on game_point_entries;
create trigger game_point_entry_provenance after insert on game_point_entries
  for each row execute function on_game_point_entry_provenance();

-- One SQL statement posts both legs; errors roll back transfer, entries and lots.
create or replace function transfer_game_points(
  p_sender text,p_recipient text,p_amount integer,p_key text,p_description text,
  p_game text default null,p_room text default null,p_match text default null,p_event text default null
) returns game_point_transfers language plpgsql as $$
declare t game_point_transfers; locked_count integer; v_prev_write text;
begin
  if p_sender is null or p_recipient is null or p_sender=p_recipient or p_amount is null or p_amount<=0 then
    raise exception 'Invalid game point transfer';
  end if;
  -- Match gameplay's deterministic wallet-first ordering.
  perform 1 from wallets where user_id in (p_sender,p_recipient) order by user_id collate "C" for update;
  get diagnostics locked_count = row_count;
  if locked_count <> 2 then raise exception 'Unknown game point account'; end if;
  select * into t from game_point_transfers where sender_id=p_sender and idempotency_key=btrim(p_key);
  if found then
    if row(t.recipient_id,t.amount,t.description,t.game_id,t.room_id,t.match_id,t.event_id)
      is distinct from row(p_recipient,p_amount,btrim(p_description),p_game,p_room,p_match,p_event) then
      raise exception 'Game point idempotency conflict';
    end if;
    return t;
  end if;
  -- Preserve existing collateral locks; provenance does not determine spendability.
  if (select gc_balance - locked_collateral from wallets where user_id=p_sender) < p_amount then
    raise exception 'Insufficient game points';
  end if;
  v_prev_write := current_setting('rave.game_point_write', true);
  perform set_config('rave.game_point_write', 'on', true);
  begin
    insert into game_point_transfers(sender_id,recipient_id,amount,idempotency_key,description,game_id,room_id,match_id,event_id)
      values(p_sender,p_recipient,p_amount,btrim(p_key),btrim(p_description),p_game,p_room,p_match,p_event) returning * into t;
    perform append_game_point_entry(p_sender,'debit',-p_amount,t.description,'internal_transfer',
      'transfer:'||t.id||':out',p_room,p_match,p_event,jsonb_build_object('_gp_transfer_id',t.id));
    perform append_game_point_entry(p_recipient,'credit',p_amount,t.description,'internal_transfer',
      'transfer:'||t.id||':in',p_room,p_match,p_event,jsonb_build_object('_gp_transfer_id',t.id));
  exception when others then
    perform set_config('rave.game_point_write', coalesce(v_prev_write, ''), true);
    raise;
  end;
  perform set_config('rave.game_point_write', coalesce(v_prev_write, ''), true);
  return t;
end $$;

create or replace view game_point_lot_balances as
select l.*,l.amount-coalesce((select sum(c.amount) from game_point_consumptions c where c.lot_id=l.id),0) as remaining
from game_point_lots l;

-- Read-only diagnostics expose missing provenance, broken sequences, overconsumed
-- lots, invalid ancestry and incomplete/unbalanced transfer legs.
create or replace view game_point_integrity_issues as
select e.account_id,e.id as entry_id,'entry_provenance'::text as issue
from game_point_entries e left join game_point_provenance p on p.entry_id=e.id
where p.entry_id is null or (e.delta>0 and (select coalesce(sum(l.amount),0) from game_point_lots l where l.credit_entry_id=e.id)<>e.delta)
  or (e.delta<0 and (select coalesce(sum(c.amount),0) from game_point_consumptions c where c.debit_entry_id=e.id)<>-e.delta)
union all
select account_id,id,'sequence_or_balance_chain' from (
  select e.*,row_number() over(partition by account_id order by seq) as expected_seq,
    lag(balance_after,1,0) over(partition by account_id order by seq) as expected_before
  from game_point_entries e
) e where seq<>expected_seq or balance_before<>expected_before or balance_after::bigint<>balance_before::bigint+delta
union all
select l.account_id,l.credit_entry_id,'lot_lineage' from game_point_lot_balances l
join game_point_entries e on e.id=l.credit_entry_id
left join game_point_consumptions c on c.id=l.parent_consumption_id
left join game_point_lots parent on parent.id=c.lot_id
left join game_point_provenance cp on cp.entry_id=l.credit_entry_id
left join game_point_provenance dp on dp.entry_id=c.debit_entry_id
where l.remaining<0 or e.delta<=0 or e.account_id<>l.account_id
  or (l.parent_consumption_id is null and (l.root_entry_id<>l.credit_entry_id or cp.transfer_id is not null))
  or (l.parent_consumption_id is not null and (l.root_entry_id<>parent.root_entry_id or l.amount<>c.amount
    or cp.transfer_id is null or cp.transfer_id is distinct from dp.transfer_id or parent.id>=l.id))
union all
select e.account_id,e.id,'consumption_account' from game_point_consumptions c
join game_point_entries e on e.id=c.debit_entry_id join game_point_lots l on l.id=c.lot_id
where e.delta>=0 or e.account_id<>l.account_id or l.credit_entry_id>=e.id
union all
select a.account_id,null::bigint,'transfer_pair' from game_point_transfers t
cross join lateral (values(t.sender_id),(t.recipient_id)) a(account_id)
where (select count(*) from game_point_provenance p where p.transfer_id=t.id)<>2
  or not exists(select 1 from game_point_provenance p join game_point_entries e on e.id=p.entry_id
    where p.transfer_id=t.id and p.direction='out' and e.account_id=t.sender_id and e.delta=-t.amount)
  or not exists(select 1 from game_point_provenance p join game_point_entries e on e.id=p.entry_id
    where p.transfer_id=t.id and p.direction='in' and e.account_id=t.recipient_id and e.delta=t.amount);

create or replace function check_game_point_transfer_pair() returns trigger language plpgsql as $$
begin
  if (select count(*) from game_point_provenance where transfer_id=new.id)<>2 then
    raise exception 'Incomplete game point transfer';
  end if;
  return new;
end $$;
drop trigger if exists game_point_transfer_pair on game_point_transfers;
create constraint trigger game_point_transfer_pair after insert on game_point_transfers
  deferrable initially deferred for each row execute function check_game_point_transfer_pair();

-- All provenance facts are append-only. No residual balance is mutable: it is
-- derived from original lot amounts minus immutable consumptions.
do $$ declare n text; begin
  foreach n in array array['game_point_transfers','game_point_provenance','game_point_lots','game_point_consumptions'] loop
    execute format('drop trigger if exists provenance_insert_guard on %I',n);
    execute format('create trigger provenance_insert_guard before insert on %I for each row execute function guard_game_point_balance_write()',n);
    execute format('drop trigger if exists provenance_immutable on %I',n);
    execute format('create trigger provenance_immutable before update or delete or truncate on %I for each statement execute function prevent_game_point_history_mutation()',n);
  end loop;
end $$;
