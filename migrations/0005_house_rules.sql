alter table rooms add column if not exists house_rules jsonb not null default '{}';
alter table rooms add column if not exists rules_stamp text not null default '';
alter table room_seats add column if not exists rules_stamp text not null default '';
