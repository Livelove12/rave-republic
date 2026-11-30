-- 0035_non_custodial_final_architecture.sql
-- Additive non-custodial final architecture schema (compatible with Neon PostgreSQL & PGLite).
-- Preserves existing custodial/clearing tables (0001-0034) and guard_game_external_wallet_separation().

-- 1. Direct Payout Outbox (replaces custodial withdrawal queues for settled funded matches)
CREATE TABLE IF NOT EXISTS direct_payout_outbox (
  payout_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id text NOT NULL REFERENCES matches(id),
  user_id text NOT NULL CHECK (length(trim(user_id)) > 0),
  destination_embedded_pubkey text NOT NULL CHECK (destination_embedded_pubkey ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  mint text NOT NULL CHECK (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  gross_atoms numeric(78,0) NOT NULL CHECK (gross_atoms >= 0),
  clearing_fee_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (clearing_fee_atoms >= 0),
  net_payout_atoms numeric(78,0) NOT NULL CHECK (net_payout_atoms >= 0),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'broadcasting', 'confirmed', 'failed')),
  tx_signature text NULL UNIQUE CHECK (tx_signature IS NULL OR length(trim(tx_signature)) > 0),
  slot bigint NULL CHECK (slot IS NULL OR slot > 0),
  idempotency_key text NOT NULL UNIQUE CHECK (length(trim(idempotency_key)) > 0),
  created_at bigint NOT NULL CHECK (created_at > 0),
  confirmed_at bigint NULL CHECK (confirmed_at IS NULL OR confirmed_at >= created_at),
  CHECK (gross_atoms = clearing_fee_atoms + net_payout_atoms),
  CHECK (status <> 'confirmed' OR (tx_signature IS NOT NULL AND slot IS NOT NULL AND confirmed_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_direct_payout_outbox_match_user
  ON direct_payout_outbox (match_id, user_id);
CREATE INDEX IF NOT EXISTS idx_direct_payout_outbox_status_created
  ON direct_payout_outbox (status, created_at);
CREATE INDEX IF NOT EXISTS idx_direct_payout_outbox_pubkey
  ON direct_payout_outbox (destination_embedded_pubkey, created_at);

CREATE OR REPLACE FUNCTION protect_direct_payout_outbox() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'direct_payout_outbox rows are append-only and cannot be deleted';
  END IF;

  IF OLD.status IN ('confirmed', 'failed') THEN
    RAISE EXCEPTION 'direct_payout_outbox rows in terminal status % are immutable', OLD.status;
  END IF;

  IF NEW.payout_id IS DISTINCT FROM OLD.payout_id
    OR NEW.match_id IS DISTINCT FROM OLD.match_id
    OR NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.destination_embedded_pubkey IS DISTINCT FROM OLD.destination_embedded_pubkey
    OR NEW.mint IS DISTINCT FROM OLD.mint
    OR NEW.gross_atoms IS DISTINCT FROM OLD.gross_atoms
    OR NEW.clearing_fee_atoms IS DISTINCT FROM OLD.clearing_fee_atoms
    OR NEW.net_payout_atoms IS DISTINCT FROM OLD.net_payout_atoms
    OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'direct_payout_outbox origination fields are immutable';
  END IF;

  IF (OLD.tx_signature IS NOT NULL AND NEW.tx_signature IS DISTINCT FROM OLD.tx_signature)
    OR (OLD.slot IS NOT NULL AND NEW.slot IS DISTINCT FROM OLD.slot)
    OR (OLD.confirmed_at IS NOT NULL AND NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at) THEN
    RAISE EXCEPTION 'direct_payout_outbox settlement fields cannot be modified once set';
  END IF;

  IF OLD.status = 'broadcasting' AND NEW.status = 'queued' THEN
    RAISE EXCEPTION 'direct_payout_outbox cannot regress from broadcasting to queued';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_direct_payout_outbox ON direct_payout_outbox;
CREATE TRIGGER trg_protect_direct_payout_outbox
  BEFORE UPDATE OR DELETE ON direct_payout_outbox
  FOR EACH ROW EXECUTE FUNCTION protect_direct_payout_outbox();

-- 2. Cleared Provenance Allowance
-- Usable allowance formula:
--   GREATEST(0, total_cleared_in_atoms - total_spent_in_economy_atoms - total_exited_external_atoms)
CREATE TABLE IF NOT EXISTS cleared_provenance_allowance (
  user_id text NOT NULL CHECK (length(trim(user_id)) > 0),
  embedded_pubkey text NOT NULL CHECK (embedded_pubkey ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  mint text NOT NULL CHECK (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  total_cleared_in_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (total_cleared_in_atoms >= 0),
  total_spent_in_economy_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (total_spent_in_economy_atoms >= 0),
  total_exited_external_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (total_exited_external_atoms >= 0),
  updated_at bigint NOT NULL CHECK (updated_at > 0),
  PRIMARY KEY (user_id, mint)
);

-- Reverse-order compatibility: databases that created the allowance table before
-- total_exited_external_atoms existed still get the exit counter.
ALTER TABLE cleared_provenance_allowance
  ADD COLUMN IF NOT EXISTS total_exited_external_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (total_exited_external_atoms >= 0);

CREATE INDEX IF NOT EXISTS idx_cleared_provenance_allowance_pubkey_mint
  ON cleared_provenance_allowance (embedded_pubkey, mint);

CREATE OR REPLACE FUNCTION usable_cleared_allowance_atoms(
  p_total_cleared_in_atoms numeric(78,0),
  p_total_spent_in_economy_atoms numeric(78,0),
  p_total_exited_external_atoms numeric(78,0)
) RETURNS numeric(78,0)
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT GREATEST(
    0::numeric(78,0),
    p_total_cleared_in_atoms - p_total_spent_in_economy_atoms - p_total_exited_external_atoms
  );
$$;

CREATE OR REPLACE FUNCTION protect_cleared_provenance_allowance() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'cleared_provenance_allowance rows cannot be deleted';
  END IF;

  IF NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.embedded_pubkey IS DISTINCT FROM OLD.embedded_pubkey
    OR NEW.mint IS DISTINCT FROM OLD.mint THEN
    RAISE EXCEPTION 'cleared_provenance_allowance identity fields are immutable';
  END IF;

  IF NEW.total_cleared_in_atoms < OLD.total_cleared_in_atoms
    OR NEW.total_spent_in_economy_atoms < OLD.total_spent_in_economy_atoms
    OR NEW.total_exited_external_atoms < OLD.total_exited_external_atoms
    OR NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'cleared_provenance_allowance counters and timestamps are monotonically non-decreasing';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_cleared_provenance_allowance ON cleared_provenance_allowance;
CREATE TRIGGER trg_protect_cleared_provenance_allowance
  BEFORE UPDATE OR DELETE ON cleared_provenance_allowance
  FOR EACH ROW EXECUTE FUNCTION protect_cleared_provenance_allowance();

-- 3. Helius Outbound Events (strictly append-only idempotency log)
CREATE TABLE IF NOT EXISTS helius_outbound_events (
  tx_signature text PRIMARY KEY CHECK (length(trim(tx_signature)) > 0),
  embedded_pubkey text NOT NULL CHECK (embedded_pubkey ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  mint text NOT NULL CHECK (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  amount_atoms numeric(78,0) NOT NULL CHECK (amount_atoms > 0),
  processed_at bigint NOT NULL CHECK (processed_at > 0)
);

CREATE INDEX IF NOT EXISTS idx_helius_outbound_events_pubkey_mint
  ON helius_outbound_events (embedded_pubkey, mint, processed_at);

CREATE OR REPLACE FUNCTION protect_helius_outbound_events() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'helius_outbound_events is strictly append-only and immutable';
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_helius_outbound_events ON helius_outbound_events;
CREATE TRIGGER trg_protect_helius_outbound_events
  BEFORE UPDATE OR DELETE ON helius_outbound_events
  FOR EACH ROW EXECUTE FUNCTION protect_helius_outbound_events();

-- 4. Exchange Escrowed Bids
CREATE TABLE IF NOT EXISTS exchange_escrowed_bids (
  bid_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  buyer_user_id text NOT NULL CHECK (length(trim(buyer_user_id)) > 0),
  buyer_embedded_pubkey text NOT NULL CHECK (buyer_embedded_pubkey ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  asset_key text NOT NULL CHECK (asset_key IN ('bank_right_apex', 'bank_right_executive', 'bank_right_department', 'get_out_of_jail_free')),
  bid_price_atoms numeric(78,0) NOT NULL CHECK (bid_price_atoms > 0),
  escrow_tx_signature text NOT NULL UNIQUE CHECK (length(trim(escrow_tx_signature)) > 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'cancelled')),
  created_at bigint NOT NULL CHECK (created_at > 0)
);

CREATE INDEX IF NOT EXISTS idx_exchange_escrowed_bids_asset_status
  ON exchange_escrowed_bids (asset_key, status, bid_price_atoms DESC);
CREATE INDEX IF NOT EXISTS idx_exchange_escrowed_bids_buyer
  ON exchange_escrowed_bids (buyer_user_id, status, created_at);

CREATE OR REPLACE FUNCTION protect_exchange_escrowed_bids() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'exchange_escrowed_bids rows cannot be deleted';
  END IF;

  IF OLD.status IN ('accepted', 'cancelled') THEN
    RAISE EXCEPTION 'exchange_escrowed_bids rows in terminal status % are immutable', OLD.status;
  END IF;

  IF NEW.bid_id IS DISTINCT FROM OLD.bid_id
    OR NEW.buyer_user_id IS DISTINCT FROM OLD.buyer_user_id
    OR NEW.buyer_embedded_pubkey IS DISTINCT FROM OLD.buyer_embedded_pubkey
    OR NEW.asset_key IS DISTINCT FROM OLD.asset_key
    OR NEW.bid_price_atoms IS DISTINCT FROM OLD.bid_price_atoms
    OR NEW.escrow_tx_signature IS DISTINCT FROM OLD.escrow_tx_signature
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'exchange_escrowed_bids origination fields are immutable';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_exchange_escrowed_bids ON exchange_escrowed_bids;
CREATE TRIGGER trg_protect_exchange_escrowed_bids
  BEFORE UPDATE OR DELETE ON exchange_escrowed_bids
  FOR EACH ROW EXECUTE FUNCTION protect_exchange_escrowed_bids();

-- 5. Model B Mortgages (strictly overcollateralized mortgages only; no Model A / probation columns)
CREATE TABLE IF NOT EXISTS model_b_mortgages (
  mortgage_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL CHECK (length(trim(user_id)) > 0),
  banker_tier_at_open integer NOT NULL CHECK (banker_tier_at_open BETWEEN 1 AND 4),
  collateral_type text NOT NULL CHECK (collateral_type IN ('bank_right_apex', 'bank_right_executive', 'bank_right_department', 'get_out_of_jail_free')),
  collateral_asset_id text NOT NULL CHECK (length(trim(collateral_asset_id)) > 0),
  principal_atoms numeric(78,0) NOT NULL CHECK (principal_atoms > 0),
  accrued_fee_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (accrued_fee_atoms >= 0),
  fee_bps_per_epoch integer NOT NULL CHECK (fee_bps_per_epoch > 0 AND fee_bps_per_epoch <= 10000),
  grace_epochs integer NOT NULL CHECK (grace_epochs >= 1),
  foreclosure_discount_bps integer NOT NULL CHECK (foreclosure_discount_bps > 0 AND foreclosure_discount_bps <= 10000),
  due_epoch_id bigint NOT NULL CHECK (due_epoch_id > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'repaid', 'foreclosure_listed', 'foreclosed')),
  created_at bigint NOT NULL CHECK (created_at > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_model_b_mortgages_active_collateral
  ON model_b_mortgages (collateral_asset_id)
  WHERE status IN ('active', 'foreclosure_listed');
CREATE INDEX IF NOT EXISTS idx_model_b_mortgages_user_status
  ON model_b_mortgages (user_id, status, due_epoch_id);
CREATE INDEX IF NOT EXISTS idx_model_b_mortgages_status_due
  ON model_b_mortgages (status, due_epoch_id);

CREATE OR REPLACE FUNCTION protect_model_b_mortgages() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'model_b_mortgages rows cannot be deleted';
  END IF;

  IF OLD.status IN ('repaid', 'foreclosed') THEN
    RAISE EXCEPTION 'model_b_mortgages rows in terminal status % are immutable', OLD.status;
  END IF;

  IF NEW.mortgage_id IS DISTINCT FROM OLD.mortgage_id
    OR NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.banker_tier_at_open IS DISTINCT FROM OLD.banker_tier_at_open
    OR NEW.collateral_type IS DISTINCT FROM OLD.collateral_type
    OR NEW.collateral_asset_id IS DISTINCT FROM OLD.collateral_asset_id
    OR NEW.principal_atoms IS DISTINCT FROM OLD.principal_atoms
    OR NEW.fee_bps_per_epoch IS DISTINCT FROM OLD.fee_bps_per_epoch
    OR NEW.grace_epochs IS DISTINCT FROM OLD.grace_epochs
    OR NEW.foreclosure_discount_bps IS DISTINCT FROM OLD.foreclosure_discount_bps
    OR NEW.due_epoch_id IS DISTINCT FROM OLD.due_epoch_id
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'model_b_mortgages origination fields are immutable';
  END IF;

  IF NEW.accrued_fee_atoms < OLD.accrued_fee_atoms THEN
    RAISE EXCEPTION 'model_b_mortgages accrued_fee_atoms cannot decrease';
  END IF;

  IF OLD.status = 'foreclosure_listed' AND NEW.status = 'active' THEN
    RAISE EXCEPTION 'model_b_mortgages cannot revert from foreclosure_listed to active';
  END IF;

  IF OLD.status = 'active' AND NEW.status = 'foreclosed' THEN
    RAISE EXCEPTION 'model_b_mortgages must transition through foreclosure_listed before foreclosed';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_model_b_mortgages ON model_b_mortgages;
CREATE TRIGGER trg_protect_model_b_mortgages
  BEFORE UPDATE OR DELETE ON model_b_mortgages
  FOR EACH ROW EXECUTE FUNCTION protect_model_b_mortgages();

-- 6. On-Chain Economy Receipts (strictly append-only Solscan audit log)
CREATE TABLE IF NOT EXISTS onchain_economy_receipts (
  receipt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action_type text NOT NULL CONSTRAINT onchain_economy_receipts_action_type_check CHECK (
    action_type IN (
      'match_payout',
      'exchange_trade',
      'bank_right_buy',
      'foreclosure',
      'backing_bet',
      'epoch_claim',
      'exchange_instant_buy',
      'exchange_bid_accept',
      'mortgage_disburse',
      'backing_payout'
    )
  ),
  user_id text NOT NULL CHECK (length(trim(user_id)) > 0),
  mint text NOT NULL CHECK (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  amount_atoms numeric(78,0) NOT NULL CHECK (amount_atoms >= 0),
  tx_signature text NOT NULL UNIQUE CHECK (length(trim(tx_signature)) > 0),
  slot bigint NOT NULL CHECK (slot > 0),
  created_at bigint NOT NULL CHECK (created_at > 0)
);

-- The receipt log shipped with a narrower allow-list in an earlier file that
-- reused this migration number. CREATE TABLE IF NOT EXISTS skips the inline
-- constraint on a database that already has the table, so rebuild it here: the
-- effective allow-list must not depend on which duplicate file ran first.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'onchain_economy_receipts'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%action_type%'
  LOOP
    EXECUTE format('ALTER TABLE onchain_economy_receipts DROP CONSTRAINT %I', r.conname);
  END LOOP;

  ALTER TABLE onchain_economy_receipts
    ADD CONSTRAINT onchain_economy_receipts_action_type_check CHECK (
      action_type IN (
        'match_payout',
        'exchange_trade',
        'bank_right_buy',
        'foreclosure',
        'backing_bet',
        'epoch_claim',
        'exchange_instant_buy',
        'exchange_bid_accept',
        'mortgage_disburse',
        'backing_payout'
      )
    );
END
$$;

CREATE INDEX IF NOT EXISTS idx_onchain_economy_receipts_user_created
  ON onchain_economy_receipts (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_onchain_economy_receipts_action_slot
  ON onchain_economy_receipts (action_type, slot);

CREATE OR REPLACE FUNCTION protect_onchain_economy_receipts() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'onchain_economy_receipts is strictly append-only and immutable';
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_onchain_economy_receipts ON onchain_economy_receipts;
CREATE TRIGGER trg_protect_onchain_economy_receipts
  BEFORE UPDATE OR DELETE ON onchain_economy_receipts
  FOR EACH ROW EXECUTE FUNCTION protect_onchain_economy_receipts();
