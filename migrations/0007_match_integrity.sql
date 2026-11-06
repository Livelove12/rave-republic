alter table matches add column if not exists action_revision integer not null default 0;

create table if not exists match_action_receipts (
  match_id text not null references matches(id),
  action_id uuid not null,
  actor_id text not null,
  request_hash text not null,
  action_revision integer not null,
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (match_id, action_id),
  unique (match_id, action_revision)
);

create table if not exists match_events (
  match_id text not null references matches(id),
  action_revision integer not null,
  action_id uuid not null,
  actor_id text not null,
  requested_by text not null,
  occurred_at timestamptz not null,
  action jsonb not null,
  prior_state_hash text not null,
  post_state_hash text not null,
  previous_event_hash text not null,
  event_hash text not null,
  primary key (match_id, action_revision),
  unique (match_id, action_id)
);

-- Append-only even if an application query accidentally tries to rewrite history.
create or replace function prevent_match_history_mutation() returns trigger as $$
begin
  raise exception 'Match integrity history is append-only';
end;
$$ language plpgsql;

do $$ begin
  if not exists (select 1 from pg_trigger where tgname = 'match_events_append_only') then
    create trigger match_events_append_only before update or delete on match_events
      for each row execute function prevent_match_history_mutation();
  end if;
  if not exists (select 1 from pg_trigger where tgname = 'match_receipts_append_only') then
    create trigger match_receipts_append_only before update or delete on match_action_receipts
      for each row execute function prevent_match_history_mutation();
  end if;
end $$;
