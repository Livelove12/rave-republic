-- Keep existing snapshots on their original denominator; new snapshots opt in.
alter table economy_reward_snapshots add column if not exists reward_basis text
 not null default 'legacy' check (reward_basis in ('legacy','active-equal-v1'));
