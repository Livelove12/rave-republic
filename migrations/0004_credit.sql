-- GC Advance / credit-line columns. Idempotent.
alter table wallets add column if not exists advance_principal integer not null default 0;
alter table wallets add column if not exists advance_fee integer not null default 0;

alter table room_seats add column if not exists advance_principal integer not null default 0;
alter table room_seats add column if not exists advance_fee integer not null default 0;
alter table room_seats add column if not exists extra_mm integer not null default 0;

-- already have tx_log; no need to recreate
