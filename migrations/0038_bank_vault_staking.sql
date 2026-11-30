-- Bank Vault staking; PostgreSQL compatible with Neon and PGLite.
-- 0035 is already allocated to non-custodial final architecture.
-- Epochs last five hours. The staking service sets unlock_epoch_id and verifies
-- maturity before withdrawal; lock_epochs cannot be less than one full epoch.

CREATE TABLE IF NOT EXISTS bank_vault_pools (
  mint text PRIMARY KEY CHECK (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  total_staked_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (total_staked_atoms >= 0),
  -- Fixed-point reward accumulator, scaled by 10^18 (never floating point).
  acc_reward_per_share numeric(78,0) NOT NULL DEFAULT 0 CHECK (acc_reward_per_share >= 0),
  total_jail_penalties_redistributed_atoms numeric(78,0) NOT NULL DEFAULT 0
    CHECK (total_jail_penalties_redistributed_atoms >= 0),
  updated_at bigint NOT NULL CHECK (updated_at > 0)
);

CREATE TABLE IF NOT EXISTS bank_vault_stakes (
  stake_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL CHECK (length(trim(user_id)) > 0),
  embedded_pubkey text NOT NULL CHECK (embedded_pubkey ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  mint text NOT NULL REFERENCES bank_vault_pools(mint),
  principal_atoms numeric(78,0) NOT NULL CHECK (principal_atoms > 0),
  reward_debt numeric(78,0) NOT NULL CHECK (reward_debt >= 0),
  lock_epochs integer NOT NULL DEFAULT 1 CHECK (lock_epochs >= 1),
  unlock_epoch_id bigint NOT NULL CHECK (unlock_epoch_id > 0),
  status text NOT NULL DEFAULT 'locked'
    CHECK (status IN ('locked', 'matured_withdrawn', 'jailed_early_exit')),
  entry_tx_signature text NOT NULL UNIQUE CHECK (length(trim(entry_tx_signature)) > 0),
  exit_tx_signature text NULL CHECK (exit_tx_signature IS NULL OR length(trim(exit_tx_signature)) > 0),
  created_at bigint NOT NULL CHECK (created_at > 0),
  exited_at bigint NULL CHECK (exited_at IS NULL OR exited_at >= created_at),
  CHECK ((status = 'locked' AND exited_at IS NULL AND exit_tx_signature IS NULL)
    OR (status <> 'locked' AND exited_at IS NOT NULL)),
  -- Bind audit identity and amount to the original stake, not caller-supplied values.
  UNIQUE (stake_id, user_id, principal_atoms)
);

CREATE INDEX IF NOT EXISTS idx_bank_vault_stakes_user_status
  ON bank_vault_stakes (user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bank_vault_stakes_mint_unlock
  ON bank_vault_stakes (mint, unlock_epoch_id) WHERE status = 'locked';

CREATE OR REPLACE FUNCTION protect_bank_vault_pools() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'bank_vault_pools rows cannot be deleted';
  END IF;
  IF NEW.mint IS DISTINCT FROM OLD.mint THEN
    RAISE EXCEPTION 'bank_vault_pools mint is immutable';
  END IF;
  IF NEW.acc_reward_per_share < OLD.acc_reward_per_share
    OR NEW.total_jail_penalties_redistributed_atoms < OLD.total_jail_penalties_redistributed_atoms
    OR NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'bank_vault_pools reward counters and timestamps cannot decrease';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_bank_vault_pools ON bank_vault_pools;
CREATE TRIGGER trg_protect_bank_vault_pools
  BEFORE UPDATE OR DELETE ON bank_vault_pools
  FOR EACH ROW EXECUTE FUNCTION protect_bank_vault_pools();

CREATE OR REPLACE FUNCTION protect_bank_vault_stakes() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'bank_vault_stakes rows cannot be deleted';
  END IF;
  IF OLD.status IN ('matured_withdrawn', 'jailed_early_exit') THEN
    RAISE EXCEPTION 'bank_vault_stakes terminal rows are immutable';
  END IF;
  IF NEW.stake_id IS DISTINCT FROM OLD.stake_id
    OR NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.embedded_pubkey IS DISTINCT FROM OLD.embedded_pubkey
    OR NEW.mint IS DISTINCT FROM OLD.mint
    OR NEW.principal_atoms IS DISTINCT FROM OLD.principal_atoms
    OR NEW.lock_epochs IS DISTINCT FROM OLD.lock_epochs
    OR NEW.unlock_epoch_id IS DISTINCT FROM OLD.unlock_epoch_id
    OR NEW.entry_tx_signature IS DISTINCT FROM OLD.entry_tx_signature
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'bank_vault_stakes origination fields are immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_bank_vault_stakes ON bank_vault_stakes;
CREATE TRIGGER trg_protect_bank_vault_stakes
  BEFORE UPDATE OR DELETE ON bank_vault_stakes
  FOR EACH ROW EXECUTE FUNCTION protect_bank_vault_stakes();

CREATE TABLE IF NOT EXISTS bank_vault_jail_events (
  event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stake_id uuid NOT NULL UNIQUE,
  user_id text NOT NULL CHECK (length(trim(user_id)) > 0),
  principal_atoms numeric(78,0) NOT NULL CHECK (principal_atoms > 0),
  penalty_atoms numeric(78,0) NOT NULL CHECK (penalty_atoms >= 0),
  net_returned_atoms numeric(78,0) NOT NULL CHECK (net_returned_atoms >= 0),
  tx_signature text NULL CHECK (tx_signature IS NULL OR length(trim(tx_signature)) > 0),
  created_at bigint NOT NULL CHECK (created_at > 0),
  FOREIGN KEY (stake_id, user_id, principal_atoms)
    REFERENCES bank_vault_stakes (stake_id, user_id, principal_atoms),
  -- 20% penalty rounded down to whole atoms; return all remaining atoms (80% + dust).
  CHECK (penalty_atoms = div(principal_atoms, 5)),
  CHECK (net_returned_atoms = principal_atoms - penalty_atoms)
);

CREATE INDEX IF NOT EXISTS idx_bank_vault_jail_events_user_created
  ON bank_vault_jail_events (user_id, created_at DESC);

-- Same row-level append-only pattern as 0011_multi_token_wagers.sql.
-- A NULL signature is allowed at insert time but cannot later be backfilled.
CREATE OR REPLACE FUNCTION protect_bank_vault_jail_events() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'bank_vault_jail_events is strictly append-only and immutable';
END;
$$;

DROP TRIGGER IF EXISTS immutable_bank_vault_jail_events ON bank_vault_jail_events;
CREATE TRIGGER immutable_bank_vault_jail_events
  BEFORE UPDATE OR DELETE ON bank_vault_jail_events
  FOR EACH ROW EXECUTE FUNCTION protect_bank_vault_jail_events();
