-- Funding intent is durable BEFORE dispatch. A timeout never frees collateral.
create table if not exists economy_overdraft_funding (
 overdraft_id text primary key references economy_overdrafts(id),
 status text not null check (status in ('queued','dispatching','submitted','confirmed','failed','cancelled')),
 signature text,
 receipt_signature text unique,
 verified_payload jsonb,
 updated_at bigint not null,
 check ((status='confirmed' and receipt_signature is not null and verified_payload is not null)
     or (status<>'confirmed' and receipt_signature is null and verified_payload is null))
);
-- Old reservations are ambiguous, never automatically resubmit a possible loan.
insert into economy_overdraft_funding(overdraft_id,status,updated_at)
 select id,'dispatching',created_at from economy_overdrafts where status='reserved'
 on conflict do nothing;
