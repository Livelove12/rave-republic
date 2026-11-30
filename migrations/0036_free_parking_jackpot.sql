-- 0036_free_parking_jackpot.sql
-- Additive Free Parking Jackpot schema (compatible with Neon PostgreSQL & PGLite).
-- Purely additive: preserves all prior migrations (0001-0035) and core Monopoly gameplay tables.
--
-- Round lifecycle: a round starts 'active' with a 15 minute timer (started_at + 900000 ms).
-- Each ticket purchase extends ends_at, hard-capped by app logic at buy time now + 3600000 ms.
-- The final ticket holder is paid the pot on expiry; rounds then move 'active' -> 'settling' -> 'settled'.

-- 1. Free Parking Rounds
CREATE TABLE IF NOT EXISTS free_parking_rounds (
  round_id bigserial PRIMARY KEY,
  mint text NOT NULL CHECK (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  base_ticket_price_atoms numeric(78,0) NOT NULL CHECK (base_ticket_price_atoms > 0),
  price_increment_bps integer NOT NULL DEFAULT 200 CHECK (price_increment_bps >= 0 AND price_increment_bps <= 10000),
  pot_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (pot_atoms >= 0),
  dividend_pool_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (dividend_pool_atoms >= 0),
  total_tickets integer NOT NULL DEFAULT 0 CHECK (total_tickets >= 0),
  last_buyer_user_id text NULL CHECK (last_buyer_user_id IS NULL OR length(trim(last_buyer_user_id)) > 0),
  last_buyer_embedded_pubkey text NULL CHECK (last_buyer_embedded_pubkey IS NULL OR last_buyer_embedded_pubkey ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  started_at bigint NOT NULL CHECK (started_at > 0),
  ends_at bigint NOT NULL CHECK (ends_at > started_at),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'settling', 'settled')),
  payout_tx_signature text NULL UNIQUE CHECK (payout_tx_signature IS NULL OR length(trim(payout_tx_signature)) > 0),
  CHECK ((last_buyer_user_id IS NULL) = (last_buyer_embedded_pubkey IS NULL)),
  CHECK (status <> 'settled' OR payout_tx_signature IS NOT NULL OR total_tickets = 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_free_parking_rounds_one_active_per_mint
  ON free_parking_rounds (mint)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_free_parking_rounds_status_ends
  ON free_parking_rounds (status, ends_at);
CREATE INDEX IF NOT EXISTS idx_free_parking_rounds_mint_started
  ON free_parking_rounds (mint, started_at DESC);

CREATE OR REPLACE FUNCTION protect_free_parking_rounds() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'free_parking_rounds rows cannot be deleted';
  END IF;

  IF OLD.status = 'settled' THEN
    RAISE EXCEPTION 'free_parking_rounds rows in terminal status settled are immutable';
  END IF;

  IF NEW.round_id IS DISTINCT FROM OLD.round_id
    OR NEW.mint IS DISTINCT FROM OLD.mint
    OR NEW.base_ticket_price_atoms IS DISTINCT FROM OLD.base_ticket_price_atoms
    OR NEW.price_increment_bps IS DISTINCT FROM OLD.price_increment_bps
    OR NEW.started_at IS DISTINCT FROM OLD.started_at THEN
    RAISE EXCEPTION 'free_parking_rounds origination fields are immutable';
  END IF;

  IF NEW.pot_atoms < OLD.pot_atoms
    OR NEW.dividend_pool_atoms < OLD.dividend_pool_atoms
    OR NEW.total_tickets < OLD.total_tickets
    OR NEW.ends_at < OLD.ends_at THEN
    RAISE EXCEPTION 'free_parking_rounds pot, dividend pool, ticket count and ends_at are monotonically non-decreasing';
  END IF;

  IF OLD.status = 'settling' AND NEW.status = 'active' THEN
    RAISE EXCEPTION 'free_parking_rounds cannot regress from settling to active';
  END IF;

  IF OLD.payout_tx_signature IS NOT NULL
    AND NEW.payout_tx_signature IS DISTINCT FROM OLD.payout_tx_signature THEN
    RAISE EXCEPTION 'free_parking_rounds payout_tx_signature cannot be modified once set';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_free_parking_rounds ON free_parking_rounds;
CREATE TRIGGER trg_protect_free_parking_rounds
  BEFORE UPDATE OR DELETE ON free_parking_rounds
  FOR EACH ROW EXECUTE FUNCTION protect_free_parking_rounds();

-- 2. Free Parking Tickets (per-round, per-user ticket balances & dividend debt accounting)
CREATE TABLE IF NOT EXISTS free_parking_tickets (
  round_id bigint NOT NULL REFERENCES free_parking_rounds(round_id),
  user_id text NOT NULL CHECK (length(trim(user_id)) > 0),
  embedded_pubkey text NOT NULL CHECK (embedded_pubkey ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  ticket_count integer NOT NULL DEFAULT 0 CHECK (ticket_count >= 0),
  dividend_debt_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (dividend_debt_atoms >= 0),
  claimed_dividends_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (claimed_dividends_atoms >= 0),
  PRIMARY KEY (round_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_free_parking_tickets_user
  ON free_parking_tickets (user_id, round_id DESC);
CREATE INDEX IF NOT EXISTS idx_free_parking_tickets_pubkey
  ON free_parking_tickets (embedded_pubkey, round_id DESC);

CREATE OR REPLACE FUNCTION protect_free_parking_tickets() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'free_parking_tickets rows cannot be deleted';
  END IF;

  IF NEW.round_id IS DISTINCT FROM OLD.round_id
    OR NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.embedded_pubkey IS DISTINCT FROM OLD.embedded_pubkey THEN
    RAISE EXCEPTION 'free_parking_tickets identity fields are immutable';
  END IF;

  IF NEW.ticket_count < OLD.ticket_count
    OR NEW.dividend_debt_atoms < OLD.dividend_debt_atoms
    OR NEW.claimed_dividends_atoms < OLD.claimed_dividends_atoms THEN
    RAISE EXCEPTION 'free_parking_tickets counters are monotonically non-decreasing';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_free_parking_tickets ON free_parking_tickets;
CREATE TRIGGER trg_protect_free_parking_tickets
  BEFORE UPDATE OR DELETE ON free_parking_tickets
  FOR EACH ROW EXECUTE FUNCTION protect_free_parking_tickets();

-- 3. Free Parking Purchases (strictly append-only on-chain purchase audit log)
CREATE TABLE IF NOT EXISTS free_parking_purchases (
  purchase_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  round_id bigint NOT NULL REFERENCES free_parking_rounds(round_id),
  user_id text NOT NULL CHECK (length(trim(user_id)) > 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  total_paid_atoms numeric(78,0) NOT NULL CHECK (total_paid_atoms > 0),
  tx_signature text NOT NULL UNIQUE CHECK (length(trim(tx_signature)) > 0),
  created_at bigint NOT NULL CHECK (created_at > 0)
);

CREATE INDEX IF NOT EXISTS idx_free_parking_purchases_round_created
  ON free_parking_purchases (round_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_free_parking_purchases_user_created
  ON free_parking_purchases (user_id, created_at DESC);

CREATE OR REPLACE FUNCTION protect_free_parking_purchases() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'free_parking_purchases is strictly append-only and immutable';
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_free_parking_purchases ON free_parking_purchases;
CREATE TRIGGER trg_protect_free_parking_purchases
  BEFORE UPDATE OR DELETE ON free_parking_purchases
  FOR EACH ROW EXECUTE FUNCTION protect_free_parking_purchases();
