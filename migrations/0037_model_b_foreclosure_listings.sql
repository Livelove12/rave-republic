-- 0037_model_b_foreclosure_listings.sql
-- Additive Model B-Only Overcollateralized Mortgage & Foreclosure schema updates.
-- Preserves all prior migrations (0001-0036) intact; compatible with Neon PostgreSQL & PGLite.

-- 1. Decouple foreclosure_listings.position_id from legacy credit_positions so it can reference
--    non-custodial model_b_mortgages.mortgage_id directly.
ALTER TABLE foreclosure_listings
  DROP CONSTRAINT IF EXISTS foreclosure_listings_position_id_fkey;

-- 2. Expand foreclosure_listings.asset_key to allow get_out_of_jail_free alongside Bank Rights.
DO $$
DECLARE
  c_name text;
BEGIN
  FOR c_name IN
    SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
     WHERE rel.relname = 'foreclosure_listings'
       AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) LIKE '%asset_key%'
  LOOP
    EXECUTE format('ALTER TABLE foreclosure_listings DROP CONSTRAINT IF EXISTS %I', c_name);
  END LOOP;
END
$$;

ALTER TABLE foreclosure_listings
  ADD CONSTRAINT foreclosure_listings_asset_key_check
  CHECK (
    asset_key IN (
      'bank_right_apex',
      'bank_right_executive',
      'bank_right_department',
      'get_out_of_jail_free'
    )
  );

-- 3. Add Model B collateral ID & direct Room Escrow disbursement metadata.
ALTER TABLE foreclosure_listings
  ADD COLUMN IF NOT EXISTS collateral_asset_id text NULL
  CHECK (collateral_asset_id IS NULL OR length(trim(collateral_asset_id)) > 0);

ALTER TABLE model_b_mortgages
  ADD COLUMN IF NOT EXISTS target_room_id text NULL;

ALTER TABLE model_b_mortgages
  ADD COLUMN IF NOT EXISTS target_room_escrow_pubkey text NULL
  CHECK (target_room_escrow_pubkey IS NULL OR target_room_escrow_pubkey ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$');

ALTER TABLE model_b_mortgages
  ADD COLUMN IF NOT EXISTS disbursement_tx_signature text NULL
  CHECK (disbursement_tx_signature IS NULL OR length(trim(disbursement_tx_signature)) > 0);
