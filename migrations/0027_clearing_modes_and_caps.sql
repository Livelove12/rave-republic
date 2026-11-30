-- Clearing modes ('public_clearing' 5% = 500 bps, 'friend_clearing' 9% = 900 bps),
-- rolling 24-hour friend-clearing cap tracker, and early-forfeit intent status.
-- Strictly Neon PostgreSQL & PGLite compatible; existing migrations (0001-0026),
-- matches, and wallets tables remain untouched.

ALTER TABLE room_wager_terms
  ADD COLUMN IF NOT EXISTS clearing_mode text NOT NULL DEFAULT 'public_clearing'
    CHECK (clearing_mode IN ('public_clearing', 'friend_clearing'));

ALTER TABLE room_wager_terms
  ADD COLUMN IF NOT EXISTS clearing_fee_bps integer NOT NULL DEFAULT 500
    CHECK (clearing_fee_bps >= 0 AND clearing_fee_bps <= 10000);

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'room_wager_terms'::regclass
      AND conname = 'room_wager_terms_clearing_fee_match'
  ) THEN
    ALTER TABLE room_wager_terms
      ADD CONSTRAINT room_wager_terms_clearing_fee_match
      CHECK (
        (clearing_mode = 'public_clearing' AND clearing_fee_bps = 500)
        OR (clearing_mode = 'friend_clearing' AND clearing_fee_bps = 900)
      );
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS friend_clearing_tracker (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  match_id text NOT NULL REFERENCES matches(id),
  room_id text NOT NULL REFERENCES room_wager_terms(room_id),
  cleared_at bigint NOT NULL CHECK (cleared_at > 0),
  UNIQUE (user_id, match_id)
);

CREATE INDEX IF NOT EXISTS friend_clearing_tracker_user_cleared_idx
  ON friend_clearing_tracker (user_id, cleared_at DESC);

DO $$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'wager_settlement_intents'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE wager_settlement_intents DROP CONSTRAINT %I', v_conname);
  END LOOP;

  ALTER TABLE wager_settlement_intents
    ADD CONSTRAINT wager_settlement_intents_status_check
    CHECK (status IN ('awaiting-verifier', 'verified', 'blocked', 'voided-early-forfeit'));
END $$;

CREATE OR REPLACE FUNCTION protect_friend_clearing_tracker() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Friend clearing tracker records are immutable';
END; $$;

DROP TRIGGER IF EXISTS immutable_friend_clearing_tracker ON friend_clearing_tracker;
CREATE TRIGGER immutable_friend_clearing_tracker
  BEFORE UPDATE OR DELETE ON friend_clearing_tracker
  FOR EACH ROW EXECUTE FUNCTION protect_friend_clearing_tracker();

DROP TRIGGER IF EXISTS friend_clearing_tracker_no_truncate ON friend_clearing_tracker;
CREATE TRIGGER friend_clearing_tracker_no_truncate
  BEFORE TRUNCATE ON friend_clearing_tracker
  FOR EACH STATEMENT EXECUTE FUNCTION protect_friend_clearing_tracker();
