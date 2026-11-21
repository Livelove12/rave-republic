-- Payout fees: 0.3% on real-money exits, never on entry or the in-game win
-- credit. The fee is fixed on the withdrawal request (immutable) and retained in
-- escrow until a reviewed sweep moves it to the 20/20/60 destinations.
ALTER TABLE basket_withdrawals ADD COLUMN IF NOT EXISTS fee_bps integer NOT NULL DEFAULT 0
  CHECK (fee_bps >= 0 AND fee_bps <= 10000);
ALTER TABLE basket_withdrawals ADD COLUMN IF NOT EXISTS fee_atoms numeric(78,0) NOT NULL DEFAULT 0
  CHECK (fee_atoms >= 0);

CREATE OR REPLACE FUNCTION protect_basket_withdrawal_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' OR (NEW.id,NEW.user_id,NEW.request_id,NEW.network,NEW.mint,NEW.decimals,NEW.amount,NEW.destination,NEW.created_at,NEW.fee_bps,NEW.fee_atoms)
 IS DISTINCT FROM (OLD.id,OLD.user_id,OLD.request_id,OLD.network,OLD.mint,OLD.decimals,OLD.amount,OLD.destination,OLD.created_at,OLD.fee_bps,OLD.fee_atoms)
 THEN RAISE EXCEPTION 'Basket withdrawal request is immutable'; END IF;
 IF OLD.status IN ('confirmed','failed') THEN RAISE EXCEPTION 'Basket withdrawal is terminal'; END IF;
 IF NOT ((OLD.status='queued' AND NEW.status='dispatching') OR
 (OLD.status='dispatching' AND NEW.status IN ('submitted','confirmed','failed')) OR
 (OLD.status='submitted' AND NEW.status IN ('confirmed','failed')))
 THEN RAISE EXCEPTION 'Invalid basket withdrawal transition'; END IF;
 RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS basket_withdrawal_request_guard ON basket_withdrawals;
CREATE TRIGGER basket_withdrawal_request_guard BEFORE UPDATE OR DELETE ON basket_withdrawals
 FOR EACH ROW EXECUTE FUNCTION protect_basket_withdrawal_request();

CREATE INDEX IF NOT EXISTS basket_fee_withdrawals ON basket_withdrawals(created_at) WHERE fee_atoms > 0 AND status = 'confirmed';
