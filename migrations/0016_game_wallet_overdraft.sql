-- Single-mint game-wallet collateral. No practice GC or normal-wallet deposits.
-- Funding/return of loan principal requires the reviewed custody adapter.
create table if not exists economy_overdrafts (
 id text primary key,
 user_id text not null references economy_accounts(user_id),
 match_id text not null,
 principal numeric(78,0) not null check (principal > 0),
 interest numeric(78,0) not null check (interest > 0),
 status text not null check (status in ('reserved','repaid','cancelled')),
 created_at bigint not null,
 settled_at bigint,
 unique(user_id,match_id),
 check ((status='reserved' and settled_at is null) or (status<>'reserved' and settled_at is not null))
);
create unique index if not exists economy_one_open_overdraft
 on economy_overdrafts(user_id) where status='reserved';
