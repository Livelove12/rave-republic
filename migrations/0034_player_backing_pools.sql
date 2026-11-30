-- Player Backing Pools: parimutuel Long/Short backing markets per seated human player
-- inside funded clearing rooms, individual backer positions, and append-only settlement receipts.
-- Compatible with both Neon PostgreSQL and PGLite.
-- Existing migrations (0001-0033) and core Monopoly gameplay tables remain untouched.

CREATE TABLE IF NOT EXISTS backing_markets (
  market_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id text NOT NULL REFERENCES room_wager_terms(room_id),
  match_id text NULL REFERENCES matches(id),
  target_user_id text NOT NULL CHECK (length(trim(target_user_id)) > 0),
  target_tier text NOT NULL CHECK (target_tier IN ('grow_25', 'dominate_60', 'shark_100')),
  target_progress_bps integer NOT NULL CHECK (target_progress_bps IN (2500, 6000, 10000)),
  is_leveraged_entry boolean NOT NULL DEFAULT false,
  long_pool_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (long_pool_atoms >= 0),
  short_pool_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (short_pool_atoms >= 0),
  house_backstop_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (house_backstop_atoms >= 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'locked', 'settled', 'voided')),
  created_at bigint NOT NULL CHECK (created_at > 0),
  UNIQUE (room_id, target_user_id),
  CHECK (
    (target_tier = 'grow_25' AND target_progress_bps = 2500)
    OR (target_tier = 'dominate_60' AND target_progress_bps = 6000)
    OR (target_tier = 'shark_100' AND target_progress_bps = 10000)
  )
);

CREATE INDEX IF NOT EXISTS backing_markets_room_target_idx
  ON backing_markets (room_id, target_user_id);

CREATE INDEX IF NOT EXISTS backing_markets_match_idx
  ON backing_markets (match_id)
  WHERE match_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS backing_markets_status_idx
  ON backing_markets (status, created_at DESC);

CREATE OR REPLACE FUNCTION protect_backing_markets() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Backing markets cannot be deleted';
  END IF;

  IF (
    NEW.market_id,
    NEW.room_id,
    NEW.target_user_id,
    NEW.target_tier,
    NEW.target_progress_bps,
    NEW.is_leveraged_entry,
    NEW.created_at
  ) IS DISTINCT FROM (
    OLD.market_id,
    OLD.room_id,
    OLD.target_user_id,
    OLD.target_tier,
    OLD.target_progress_bps,
    OLD.is_leveraged_entry,
    OLD.created_at
  ) THEN
    RAISE EXCEPTION 'Backing market identity and tier terms are immutable';
  END IF;

  IF OLD.match_id IS NOT NULL AND NEW.match_id IS DISTINCT FROM OLD.match_id THEN
    RAISE EXCEPTION 'Backing market match_id cannot be reassigned once bound';
  END IF;

  IF OLD.status IN ('settled', 'voided') THEN
    RAISE EXCEPTION 'Terminal backing markets cannot be modified';
  END IF;

  IF NEW.long_pool_atoms < OLD.long_pool_atoms
    OR NEW.short_pool_atoms < OLD.short_pool_atoms
    OR NEW.house_backstop_atoms < OLD.house_backstop_atoms
  THEN
    RAISE EXCEPTION 'Backing market pool totals cannot decrease';
  END IF;

  IF OLD.status = 'locked' AND (
    NEW.long_pool_atoms IS DISTINCT FROM OLD.long_pool_atoms
    OR NEW.short_pool_atoms IS DISTINCT FROM OLD.short_pool_atoms
  ) THEN
    RAISE EXCEPTION 'Locked backing market wager pools cannot accept new bets';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS immutable_backing_markets ON backing_markets;
CREATE TRIGGER immutable_backing_markets
  BEFORE UPDATE OR DELETE ON backing_markets
  FOR EACH ROW EXECUTE FUNCTION protect_backing_markets();

CREATE TABLE IF NOT EXISTS backing_positions (
  bet_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id uuid NOT NULL REFERENCES backing_markets(market_id),
  backer_user_id text NOT NULL CHECK (length(trim(backer_user_id)) > 0),
  side text NOT NULL CHECK (side IN ('long', 'short')),
  stake_atoms numeric(78,0) NOT NULL CHECK (stake_atoms > 0),
  payout_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (payout_atoms >= 0),
  created_at bigint NOT NULL CHECK (created_at > 0)
);

CREATE INDEX IF NOT EXISTS backing_positions_backer_created_idx
  ON backing_positions (backer_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS backing_positions_market_side_idx
  ON backing_positions (market_id, side, created_at ASC);

CREATE OR REPLACE FUNCTION protect_backing_positions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Backing positions cannot be deleted';
  END IF;

  IF (
    NEW.bet_id,
    NEW.market_id,
    NEW.backer_user_id,
    NEW.side,
    NEW.stake_atoms,
    NEW.created_at
  ) IS DISTINCT FROM (
    OLD.bet_id,
    OLD.market_id,
    OLD.backer_user_id,
    OLD.side,
    OLD.stake_atoms,
    OLD.created_at
  ) THEN
    RAISE EXCEPTION 'Backing position wager terms are immutable';
  END IF;

  IF OLD.payout_atoms > 0 AND NEW.payout_atoms IS DISTINCT FROM OLD.payout_atoms THEN
    RAISE EXCEPTION 'Settled backing position payout cannot be overwritten';
  END IF;

  IF NEW.payout_atoms < OLD.payout_atoms THEN
    RAISE EXCEPTION 'Backing position payout cannot decrease';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS immutable_backing_positions ON backing_positions;
CREATE TRIGGER immutable_backing_positions
  BEFORE UPDATE OR DELETE ON backing_positions
  FOR EACH ROW EXECUTE FUNCTION protect_backing_positions();

CREATE TABLE IF NOT EXISTS backing_settlement_receipts (
  receipt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id uuid NOT NULL UNIQUE REFERENCES backing_markets(market_id),
  final_net_worth_mm integer NOT NULL CHECK (final_net_worth_mm >= 0),
  achieved_progress_bps integer NOT NULL,
  winning_side text NOT NULL CHECK (winning_side IN ('long', 'short', 'void')),
  house_rake_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (house_rake_atoms >= 0),
  captains_cut_atoms numeric(78,0) NOT NULL DEFAULT 0 CHECK (captains_cut_atoms >= 0),
  epoch_id bigint NOT NULL CHECK (epoch_id >= 0),
  settled_at bigint NOT NULL CHECK (settled_at > 0),
  CHECK (
    (winning_side = 'long')
    OR (winning_side = 'short' AND captains_cut_atoms = 0)
    OR (winning_side = 'void' AND house_rake_atoms = 0 AND captains_cut_atoms = 0)
  )
);

CREATE INDEX IF NOT EXISTS backing_settlement_receipts_epoch_idx
  ON backing_settlement_receipts (epoch_id, settled_at DESC);

CREATE OR REPLACE FUNCTION protect_backing_settlement_receipts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Backing settlement receipts are strictly append-only and immutable';
END;
$$;

DROP TRIGGER IF EXISTS immutable_backing_settlement_receipts ON backing_settlement_receipts;
CREATE TRIGGER immutable_backing_settlement_receipts
  BEFORE UPDATE OR DELETE ON backing_settlement_receipts
  FOR EACH ROW EXECUTE FUNCTION protect_backing_settlement_receipts();
