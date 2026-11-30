-- Dual Credit Engine (Model A Cash-Margin & Model B Deed-Mortgage),
-- Bankruptcy Probation Garnishment, and Foreclosure Exchange Liquidation.
-- Compatible with both Neon PostgreSQL and PGLite.
-- Existing migrations (0001-0032) and core Monopoly gameplay tables remain untouched.

CREATE TABLE IF NOT EXISTS credit_positions (
  position_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL CHECK (length(trim(user_id)) > 0),
  model_type text NOT NULL CHECK (model_type IN ('model_a_cash_margin', 'model_b_deed_mortgage')),
  banker_tier_at_open integer NOT NULL CHECK (banker_tier_at_open >= 0),
  principal_atoms numeric(78,0) NOT NULL CHECK (principal_atoms > 0),
  accrued_fee_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (accrued_fee_atoms >= 0),
  fee_bps_per_epoch integer NOT NULL CHECK (fee_bps_per_epoch BETWEEN 0 AND 10000),
  collateral_right_id text NULL CHECK (collateral_right_id IS NULL OR length(trim(collateral_right_id)) > 0),
  grace_epochs integer NOT NULL CHECK (grace_epochs >= 0),
  foreclosure_discount_bps integer NOT NULL DEFAULT 0 CHECK (foreclosure_discount_bps BETWEEN 0 AND 10000),
  due_epoch_id bigint NOT NULL CHECK (due_epoch_id >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'repaid', 'probation', 'foreclosure_listed', 'foreclosed')
  ),
  created_at bigint NOT NULL CHECK (created_at > 0),
  updated_at bigint NOT NULL CHECK (updated_at >= created_at),
  CHECK (
    (model_type = 'model_a_cash_margin' AND collateral_right_id IS NULL)
    OR (model_type = 'model_b_deed_mortgage' AND collateral_right_id IS NOT NULL)
  )
);

-- Enforce max 1 open/probation/foreclosure_listed credit position per user at DB level.
CREATE UNIQUE INDEX IF NOT EXISTS credit_positions_one_open_per_user
  ON credit_positions (user_id)
  WHERE status IN ('active', 'probation', 'foreclosure_listed');

-- Prevent double-pledging the same Bank Right card across active/foreclosing mortgages.
CREATE UNIQUE INDEX IF NOT EXISTS credit_positions_one_open_per_collateral
  ON credit_positions (collateral_right_id)
  WHERE collateral_right_id IS NOT NULL
    AND status IN ('active', 'probation', 'foreclosure_listed');

CREATE INDEX IF NOT EXISTS credit_positions_status_due_idx
  ON credit_positions (status, due_epoch_id);

CREATE INDEX IF NOT EXISTS credit_positions_user_created_idx
  ON credit_positions (user_id, created_at DESC);

CREATE OR REPLACE FUNCTION protect_credit_positions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Credit positions cannot be deleted';
  END IF;

  IF (
    NEW.position_id,
    NEW.user_id,
    NEW.model_type,
    NEW.banker_tier_at_open,
    NEW.principal_atoms,
    NEW.fee_bps_per_epoch,
    NEW.collateral_right_id,
    NEW.grace_epochs,
    NEW.foreclosure_discount_bps,
    NEW.due_epoch_id,
    NEW.created_at
  ) IS DISTINCT FROM (
    OLD.position_id,
    OLD.user_id,
    OLD.model_type,
    OLD.banker_tier_at_open,
    OLD.principal_atoms,
    OLD.fee_bps_per_epoch,
    OLD.collateral_right_id,
    OLD.grace_epochs,
    OLD.foreclosure_discount_bps,
    OLD.due_epoch_id,
    OLD.created_at
  ) THEN
    RAISE EXCEPTION 'Credit position origination terms and identity fields are immutable';
  END IF;

  IF OLD.status IN ('repaid', 'foreclosed') THEN
    RAISE EXCEPTION 'Terminal credit positions cannot be modified';
  END IF;

  IF NEW.accrued_fee_atoms < OLD.accrued_fee_atoms THEN
    RAISE EXCEPTION 'Credit position accrued_fee_atoms cannot decrease';
  END IF;

  IF NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'Credit position updated_at cannot move backwards';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS immutable_credit_positions ON credit_positions;
CREATE TRIGGER immutable_credit_positions
  BEFORE UPDATE OR DELETE ON credit_positions
  FOR EACH ROW EXECUTE FUNCTION protect_credit_positions();

CREATE TABLE IF NOT EXISTS bankruptcy_probation (
  user_id text PRIMARY KEY CHECK (length(trim(user_id)) > 0),
  position_id uuid NOT NULL UNIQUE REFERENCES credit_positions(position_id),
  remaining_debt_atoms numeric(78,0) NOT NULL CHECK (remaining_debt_atoms >= 0),
  garnish_bps integer NOT NULL DEFAULT 5000 CHECK (garnish_bps BETWEEN 1 AND 10000),
  started_at bigint NOT NULL CHECK (started_at > 0),
  cleared_at bigint NULL CHECK (cleared_at IS NULL OR cleared_at >= started_at),
  CHECK (
    (cleared_at IS NULL AND remaining_debt_atoms > 0)
    OR (cleared_at IS NOT NULL AND remaining_debt_atoms = 0)
  )
);

CREATE INDEX IF NOT EXISTS bankruptcy_probation_active_idx
  ON bankruptcy_probation (started_at DESC)
  WHERE cleared_at IS NULL;

CREATE OR REPLACE FUNCTION protect_bankruptcy_probation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Bankruptcy probation records cannot be deleted';
  END IF;

  IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'Bankruptcy probation user_id is immutable';
  END IF;

  IF OLD.cleared_at IS NULL THEN
    IF (NEW.position_id, NEW.garnish_bps, NEW.started_at)
      IS DISTINCT FROM (OLD.position_id, OLD.garnish_bps, OLD.started_at)
    THEN
      RAISE EXCEPTION 'Active bankruptcy probation terms cannot be altered';
    END IF;
    IF NEW.remaining_debt_atoms > OLD.remaining_debt_atoms THEN
      RAISE EXCEPTION 'Active bankruptcy probation remaining_debt_atoms cannot increase';
    END IF;
  ELSE
    -- Only allow starting a fresh probation cycle for a strictly newer defaulted credit position.
    IF NEW.position_id IS NOT DISTINCT FROM OLD.position_id
      OR NEW.cleared_at IS NOT NULL
      OR NEW.remaining_debt_atoms <= 0
      OR NEW.started_at < OLD.cleared_at
    THEN
      RAISE EXCEPTION 'Cleared bankruptcy probation record is immutable until a new default occurs';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS immutable_bankruptcy_probation ON bankruptcy_probation;
CREATE TRIGGER immutable_bankruptcy_probation
  BEFORE UPDATE OR DELETE ON bankruptcy_probation
  FOR EACH ROW EXECUTE FUNCTION protect_bankruptcy_probation();

CREATE TABLE IF NOT EXISTS foreclosure_listings (
  listing_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  position_id uuid NOT NULL UNIQUE REFERENCES credit_positions(position_id),
  borrower_user_id text NOT NULL CHECK (length(trim(borrower_user_id)) > 0),
  asset_key text NOT NULL CHECK (
    asset_key IN ('bank_right_apex', 'bank_right_executive', 'bank_right_department')
  ) REFERENCES exchange_assets(asset_key),
  debt_payoff_atoms numeric(78,0) NOT NULL CHECK (debt_payoff_atoms > 0),
  discount_bps integer NOT NULL CHECK (discount_bps BETWEEN 0 AND 10000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'liquidated', 'reclaimed')),
  liquidator_user_id text NULL CHECK (liquidator_user_id IS NULL OR length(trim(liquidator_user_id)) > 0),
  listed_at bigint NOT NULL CHECK (listed_at > 0),
  settled_at bigint NULL CHECK (settled_at IS NULL OR settled_at >= listed_at),
  CHECK (
    (status = 'open' AND liquidator_user_id IS NULL AND settled_at IS NULL)
    OR (
      status = 'liquidated'
      AND liquidator_user_id IS NOT NULL
      AND liquidator_user_id <> borrower_user_id
      AND settled_at IS NOT NULL
    )
    OR (status = 'reclaimed' AND liquidator_user_id IS NULL AND settled_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS foreclosure_listings_open_idx
  ON foreclosure_listings (asset_key, listed_at ASC)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS foreclosure_listings_borrower_idx
  ON foreclosure_listings (borrower_user_id, listed_at DESC);

CREATE OR REPLACE FUNCTION protect_foreclosure_listings() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Foreclosure listings cannot be deleted';
  END IF;

  IF (
    NEW.listing_id,
    NEW.position_id,
    NEW.borrower_user_id,
    NEW.asset_key,
    NEW.debt_payoff_atoms,
    NEW.discount_bps,
    NEW.listed_at
  ) IS DISTINCT FROM (
    OLD.listing_id,
    OLD.position_id,
    OLD.borrower_user_id,
    OLD.asset_key,
    OLD.debt_payoff_atoms,
    OLD.discount_bps,
    OLD.listed_at
  ) THEN
    RAISE EXCEPTION 'Foreclosure listing terms and identity fields are immutable';
  END IF;

  IF OLD.status IN ('liquidated', 'reclaimed') THEN
    RAISE EXCEPTION 'Terminal foreclosure listings cannot be modified';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS immutable_foreclosure_listings ON foreclosure_listings;
CREATE TRIGGER immutable_foreclosure_listings
  BEFORE UPDATE OR DELETE ON foreclosure_listings
  FOR EACH ROW EXECUTE FUNCTION protect_foreclosure_listings();

-- Append-only audit log for all credit position, probation, and foreclosure transitions.
CREATE TABLE IF NOT EXISTS credit_audit_log (
  audit_id bigserial PRIMARY KEY,
  table_name text NOT NULL CHECK (
    table_name IN ('credit_positions', 'bankruptcy_probation', 'foreclosure_listings')
  ),
  entity_id text NOT NULL CHECK (length(trim(entity_id)) > 0),
  user_id text NOT NULL CHECK (length(trim(user_id)) > 0),
  op text NOT NULL CHECK (op IN ('INSERT', 'UPDATE')),
  old_status text NULL,
  new_status text NULL,
  payload jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS credit_audit_log_entity_idx
  ON credit_audit_log (table_name, entity_id, audit_id DESC);

CREATE INDEX IF NOT EXISTS credit_audit_log_user_idx
  ON credit_audit_log (user_id, audit_id DESC);

CREATE OR REPLACE FUNCTION protect_credit_audit_log() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Credit audit log is strictly append-only and immutable';
END;
$$;

DROP TRIGGER IF EXISTS immutable_credit_audit_log ON credit_audit_log;
CREATE TRIGGER immutable_credit_audit_log
  BEFORE UPDATE OR DELETE ON credit_audit_log
  FOR EACH ROW EXECUTE FUNCTION protect_credit_audit_log();

CREATE OR REPLACE FUNCTION audit_credit_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_new jsonb := to_jsonb(NEW);
  v_old jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END;
  v_entity_id text;
  v_user_id text;
  v_old_status text;
  v_new_status text;
BEGIN
  IF TG_TABLE_NAME = 'credit_positions' THEN
    v_entity_id := v_new->>'position_id';
    v_user_id := v_new->>'user_id';
    v_old_status := CASE WHEN v_old IS NOT NULL THEN v_old->>'status' ELSE NULL END;
    v_new_status := v_new->>'status';
  ELSIF TG_TABLE_NAME = 'bankruptcy_probation' THEN
    v_entity_id := v_new->>'position_id';
    v_user_id := v_new->>'user_id';
    v_old_status := CASE
      WHEN v_old IS NULL THEN NULL
      WHEN (v_old->>'cleared_at') IS NULL THEN 'probation_active'
      ELSE 'probation_cleared'
    END;
    v_new_status := CASE
      WHEN (v_new->>'cleared_at') IS NULL THEN 'probation_active'
      ELSE 'probation_cleared'
    END;
  ELSIF TG_TABLE_NAME = 'foreclosure_listings' THEN
    v_entity_id := v_new->>'listing_id';
    v_user_id := v_new->>'borrower_user_id';
    v_old_status := CASE WHEN v_old IS NOT NULL THEN v_old->>'status' ELSE NULL END;
    v_new_status := v_new->>'status';
  END IF;

  INSERT INTO credit_audit_log (
    table_name,
    entity_id,
    user_id,
    op,
    old_status,
    new_status,
    payload
  ) VALUES (
    TG_TABLE_NAME,
    v_entity_id,
    v_user_id,
    TG_OP,
    v_old_status,
    v_new_status,
    v_new
  );

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_credit_positions ON credit_positions;
CREATE TRIGGER trg_audit_credit_positions
  AFTER INSERT OR UPDATE ON credit_positions
  FOR EACH ROW EXECUTE FUNCTION audit_credit_lifecycle();

DROP TRIGGER IF EXISTS trg_audit_bankruptcy_probation ON bankruptcy_probation;
CREATE TRIGGER trg_audit_bankruptcy_probation
  AFTER INSERT OR UPDATE ON bankruptcy_probation
  FOR EACH ROW EXECUTE FUNCTION audit_credit_lifecycle();

DROP TRIGGER IF EXISTS trg_audit_foreclosure_listings ON foreclosure_listings;
CREATE TRIGGER trg_audit_foreclosure_listings
  AFTER INSERT OR UPDATE ON foreclosure_listings
  FOR EACH ROW EXECUTE FUNCTION audit_credit_lifecycle();
