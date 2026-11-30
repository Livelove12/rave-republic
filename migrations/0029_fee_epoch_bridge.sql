-- Bridge realized protocol fees (clearing fees from basket_pool_lots and 0.3%
-- withdrawal fees from confirmed basket_withdrawals) into 5-hour economy_epochs
-- and economy_pools (70% Bank / 10% Mayor / 10% Community / 10% House) while
-- preserving 0008's single-mint ledger boundary and blocking practice GC.

CREATE TABLE IF NOT EXISTS economy_protocol_fee_sweeps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_kind text NOT NULL CHECK (source_kind IN ('basket_clearing_fee', 'basket_withdrawal_fee')),
  source_id text NOT NULL,
  network text NOT NULL CHECK (network IN ('devnet', 'mainnet-beta')),
  mint text NOT NULL,
  fee_atoms numeric(78,0) NOT NULL CHECK (fee_atoms > 0),
  epoch_start bigint NOT NULL CHECK (epoch_start >= 0),
  swept_at bigint NOT NULL CHECK (swept_at > 0),
  UNIQUE (source_kind, source_id)
);

CREATE INDEX IF NOT EXISTS economy_protocol_fee_sweeps_epoch_idx
  ON economy_protocol_fee_sweeps (epoch_start, network, mint);

CREATE OR REPLACE FUNCTION guard_protocol_fee_sweep_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM economy_asset_config
    WHERE id = 1 AND network = NEW.network AND mint = NEW.mint
  ) THEN
    RAISE EXCEPTION 'Protocol fee sweeps must match configured economy_asset_config single mint and network';
  END IF;
  IF EXISTS (
    SELECT 1 FROM economy_epochs WHERE start_at = NEW.epoch_start
  ) THEN
    RAISE EXCEPTION 'Cannot sweep protocol fees into an already closed economy epoch';
  END IF;
  RETURN NEW;
END; $$;

DROP TRIGGER IF EXISTS guard_protocol_fee_sweep_insert_trigger ON economy_protocol_fee_sweeps;
CREATE TRIGGER guard_protocol_fee_sweep_insert_trigger
  BEFORE INSERT ON economy_protocol_fee_sweeps
  FOR EACH ROW EXECUTE FUNCTION guard_protocol_fee_sweep_insert();

CREATE OR REPLACE FUNCTION protect_protocol_fee_sweeps() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Protocol fee sweeps are append-only';
END; $$;

DROP TRIGGER IF EXISTS immutable_protocol_fee_sweeps ON economy_protocol_fee_sweeps;
CREATE TRIGGER immutable_protocol_fee_sweeps
  BEFORE UPDATE OR DELETE ON economy_protocol_fee_sweeps
  FOR EACH ROW EXECUTE FUNCTION protect_protocol_fee_sweeps();

DROP TRIGGER IF EXISTS protocol_fee_sweeps_no_truncate ON economy_protocol_fee_sweeps;
CREATE TRIGGER protocol_fee_sweeps_no_truncate
  BEFORE TRUNCATE ON economy_protocol_fee_sweeps
  FOR EACH STATEMENT EXECUTE FUNCTION protect_protocol_fee_sweeps();
