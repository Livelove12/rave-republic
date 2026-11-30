-- Allow room_wager_terms.clearing_fee_bps (500 bps public / 900 bps friend)
-- to be recorded in basket_pool_lots.fee_atoms while preserving pool conservation.
-- Strictly Neon PostgreSQL & PGLite compatible; existing migrations (0001-0030) remain untouched.

DO $$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'basket_pool_lots'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%fee_atoms%'
      AND pg_get_constraintdef(oid) NOT ILIKE '%allocated_atoms%'
  LOOP
    EXECUTE format('ALTER TABLE basket_pool_lots DROP CONSTRAINT %I', v_conname);
  END LOOP;

  ALTER TABLE basket_pool_lots
    ADD CONSTRAINT basket_pool_lots_fee_atoms_check
    CHECK (fee_atoms >= 0 AND fee_atoms <= accepted_atoms);
END $$;
