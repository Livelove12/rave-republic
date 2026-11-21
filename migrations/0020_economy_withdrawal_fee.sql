-- Migrate the legacy single-mint withdrawal queue to the same versioned payout
-- policy as the mixed-token wallet: 0.3% (30 bps) only when value leaves for a
-- real-money wallet. Entry and the in-game win credit stay free. The fee is fixed
-- on the immutable request and the destination receives amount - fee_atoms.
ALTER TABLE economy_withdrawals ADD COLUMN IF NOT EXISTS fee_bps integer NOT NULL DEFAULT 0
  CHECK (fee_bps >= 0 AND fee_bps <= 10000);
ALTER TABLE economy_withdrawals ADD COLUMN IF NOT EXISTS fee_atoms numeric(78,0) NOT NULL DEFAULT 0
  CHECK (fee_atoms >= 0 AND fee_atoms < amount);

CREATE OR REPLACE FUNCTION protect_economy_withdrawal_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Withdrawal request is immutable'; END IF;
 IF (NEW.id,NEW.user_id,NEW.request_id,NEW.amount,NEW.destination,NEW.created_at,NEW.fee_bps,NEW.fee_atoms)
 IS DISTINCT FROM (OLD.id,OLD.user_id,OLD.request_id,OLD.amount,OLD.destination,OLD.created_at,OLD.fee_bps,OLD.fee_atoms)
 THEN RAISE EXCEPTION 'Withdrawal request is immutable'; END IF;
 IF OLD.status IN ('confirmed','failed') THEN RAISE EXCEPTION 'Withdrawal is terminal'; END IF;
 RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS economy_withdrawal_request_guard ON economy_withdrawals;
CREATE TRIGGER economy_withdrawal_request_guard BEFORE UPDATE OR DELETE ON economy_withdrawals
 FOR EACH ROW EXECUTE FUNCTION protect_economy_withdrawal_request();

CREATE INDEX IF NOT EXISTS economy_fee_withdrawals ON economy_withdrawals(created_at)
  WHERE fee_atoms > 0 AND status = 'confirmed';
