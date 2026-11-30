-- Central Bank two-way settlement netting vault, match PnL audit log, and drip outbox.
-- Strictly Neon PostgreSQL & PGLite compatible; existing migrations (0001-0029)
-- and core gameplay tables remain untouched.

CREATE TABLE IF NOT EXISTS central_bank_vault (
  id integer PRIMARY KEY CHECK (id = 1),
  mint text NOT NULL CHECK (length(trim(mint)) > 0),
  initial_reserve_atoms numeric(78,0) NOT NULL CHECK (initial_reserve_atoms >= 0),
  available_reserve_atoms numeric(78,0) NOT NULL CHECK (available_reserve_atoms >= 0),
  total_topups_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (total_topups_atoms >= 0),
  total_surplus_absorbed_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (total_surplus_absorbed_atoms >= 0),
  max_match_topup_bps integer NOT NULL DEFAULT 5000 CHECK (max_match_topup_bps BETWEEN 0 AND 10000),
  updated_at bigint NOT NULL CHECK (updated_at >= 0)
);

CREATE TABLE IF NOT EXISTS match_bank_settlement_pnl (
  match_id text PRIMARY KEY REFERENCES matches(id),
  room_id text NOT NULL REFERENCES room_wager_terms(room_id),
  epoch_id bigint NOT NULL CHECK (epoch_id >= 0),
  escrowed_pot_atoms numeric(78,0) NOT NULL CHECK (escrowed_pot_atoms >= 0),
  final_board_value_atoms numeric(78,0) NOT NULL CHECK (final_board_value_atoms >= 0),
  net_delta_atoms numeric(78,0) NOT NULL,
  capped_topup_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (capped_topup_atoms >= 0),
  active_board_qualified boolean NOT NULL,
  created_at bigint NOT NULL CHECK (created_at > 0),
  CHECK (net_delta_atoms = final_board_value_atoms - escrowed_pot_atoms),
  CHECK (
    (active_board_qualified AND net_delta_atoms > 0 AND capped_topup_atoms <= net_delta_atoms)
    OR (capped_topup_atoms = 0)
  )
);

CREATE INDEX IF NOT EXISTS match_bank_settlement_pnl_room_idx
  ON match_bank_settlement_pnl (room_id);
CREATE INDEX IF NOT EXISTS match_bank_settlement_pnl_epoch_idx
  ON match_bank_settlement_pnl (epoch_id, created_at DESC);

CREATE TABLE IF NOT EXISTS central_bank_drip_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id text REFERENCES matches(id),
  epoch_id bigint NOT NULL CHECK (epoch_id >= 0),
  entry_type text NOT NULL CHECK (
    entry_type IN ('match_topup', 'match_surplus_inflow', 'creator_fee_replenish', 'overdraft_liquidation')
  ),
  amount_atoms numeric(78,0) NOT NULL CHECK (amount_atoms > 0),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'settled', 'failed')),
  idempotency_key text NOT NULL UNIQUE CHECK (length(trim(idempotency_key)) > 0),
  created_at bigint NOT NULL CHECK (created_at > 0)
);

CREATE INDEX IF NOT EXISTS central_bank_drip_ledger_match_idx
  ON central_bank_drip_ledger (match_id);
CREATE INDEX IF NOT EXISTS central_bank_drip_ledger_epoch_idx
  ON central_bank_drip_ledger (epoch_id, created_at DESC);
CREATE INDEX IF NOT EXISTS central_bank_drip_ledger_queued_idx
  ON central_bank_drip_ledger (created_at, id) WHERE status = 'queued';

CREATE OR REPLACE FUNCTION protect_central_bank_vault() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Central bank vault singleton cannot be deleted';
  END IF;
  IF (NEW.id, NEW.mint, NEW.initial_reserve_atoms)
    IS DISTINCT FROM (OLD.id, OLD.mint, OLD.initial_reserve_atoms)
  THEN
    RAISE EXCEPTION 'Central bank vault identity and initial reserve are immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS immutable_central_bank_vault ON central_bank_vault;
CREATE TRIGGER immutable_central_bank_vault
  BEFORE UPDATE OR DELETE ON central_bank_vault
  FOR EACH ROW EXECUTE FUNCTION protect_central_bank_vault();

CREATE OR REPLACE FUNCTION protect_match_bank_settlement_pnl() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Match bank settlement PnL records are immutable';
END;
$$;

DROP TRIGGER IF EXISTS immutable_match_bank_settlement_pnl ON match_bank_settlement_pnl;
CREATE TRIGGER immutable_match_bank_settlement_pnl
  BEFORE UPDATE OR DELETE ON match_bank_settlement_pnl
  FOR EACH ROW EXECUTE FUNCTION protect_match_bank_settlement_pnl();

CREATE OR REPLACE FUNCTION protect_central_bank_drip_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Central bank drip ledger records cannot be deleted';
  END IF;
  IF (NEW.id, NEW.match_id, NEW.epoch_id, NEW.entry_type, NEW.amount_atoms, NEW.idempotency_key, NEW.created_at)
    IS DISTINCT FROM (OLD.id, OLD.match_id, OLD.epoch_id, OLD.entry_type, OLD.amount_atoms, OLD.idempotency_key, OLD.created_at)
  THEN
    RAISE EXCEPTION 'Central bank drip ledger audit fields are immutable';
  END IF;
  IF OLD.status IN ('settled', 'failed') THEN
    RAISE EXCEPTION 'Central bank drip ledger entry is terminal';
  END IF;
  IF NOT (OLD.status = 'queued' AND NEW.status IN ('settled', 'failed')) THEN
    RAISE EXCEPTION 'Invalid central bank drip ledger status transition';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS immutable_central_bank_drip_ledger ON central_bank_drip_ledger;
CREATE TRIGGER immutable_central_bank_drip_ledger
  BEFORE UPDATE OR DELETE ON central_bank_drip_ledger
  FOR EACH ROW EXECUTE FUNCTION protect_central_bank_drip_ledger();
