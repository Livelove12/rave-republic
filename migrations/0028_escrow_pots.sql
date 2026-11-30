-- Dedicated clearing chip balances and immutable escrow pots for
-- PUBLIC_CLEARING (500 bps / 5%) and FRIEND_CLEARING (900 bps / 9%) matches.
-- Strictly Neon PostgreSQL & PGLite compatible; existing migrations (0001-0027),
-- matches, wallets, and in-game Monopoly cash mechanics remain untouched.

CREATE TABLE IF NOT EXISTS clearing_chip_accounts (
  user_id text PRIMARY KEY,
  deposited_raw_chips numeric(78,0) NOT NULL DEFAULT 0 CHECK (deposited_raw_chips >= 0),
  locked_escrow_chips numeric(78,0) NOT NULL DEFAULT 0 CHECK (locked_escrow_chips >= 0),
  updated_at bigint NOT NULL CHECK (updated_at > 0)
);

CREATE TABLE IF NOT EXISTS clearing_chip_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES clearing_chip_accounts(user_id),
  kind text NOT NULL CHECK (kind IN ('deposit_credit', 'escrow_lock', 'escrow_refund')),
  amount numeric(78,0) NOT NULL CHECK (amount > 0),
  balance_before numeric(78,0) NOT NULL CHECK (balance_before >= 0),
  balance_after numeric(78,0) NOT NULL CHECK (balance_after >= 0),
  room_id text REFERENCES room_wager_terms(room_id),
  match_id text REFERENCES matches(id),
  deposit_id uuid REFERENCES wager_deposits(id),
  idempotency_key text NOT NULL UNIQUE,
  created_at bigint NOT NULL CHECK (created_at > 0)
);

CREATE INDEX IF NOT EXISTS clearing_chip_ledger_user_created_idx
  ON clearing_chip_ledger (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS escrow_pots (
  match_id text PRIMARY KEY REFERENCES matches(id),
  room_id text NOT NULL UNIQUE REFERENCES room_wager_terms(room_id),
  clearing_mode text NOT NULL CHECK (clearing_mode IN ('public_clearing', 'friend_clearing')),
  clearing_fee_bps integer NOT NULL CHECK (
    (clearing_mode = 'public_clearing' AND clearing_fee_bps = 500)
    OR (clearing_mode = 'friend_clearing' AND clearing_fee_bps = 900)
  ),
  seat_count integer NOT NULL CHECK (seat_count >= 2),
  entry_stake numeric(78,0) NOT NULL CHECK (entry_stake > 0),
  total_staked numeric(78,0) NOT NULL CHECK (total_staked = entry_stake * seat_count),
  clearing_fee numeric(78,0) NOT NULL CHECK (clearing_fee >= 0 AND clearing_fee <= total_staked),
  max_payout numeric(78,0) NOT NULL CHECK (max_payout = total_staked - clearing_fee),
  house_subsidy numeric(78,0) NOT NULL DEFAULT 0 CHECK (house_subsidy = 0),
  bonus_minted numeric(78,0) NOT NULL DEFAULT 0 CHECK (bonus_minted = 0),
  status text NOT NULL DEFAULT 'locked' CHECK (status IN ('locked', 'settled', 'refunded', 'voided')),
  locked_at bigint NOT NULL CHECK (locked_at > 0),
  updated_at bigint NOT NULL CHECK (updated_at >= locked_at)
);

CREATE TABLE IF NOT EXISTS escrow_pot_entries (
  match_id text NOT NULL REFERENCES escrow_pots(match_id),
  room_id text NOT NULL REFERENCES room_wager_terms(room_id),
  user_id text NOT NULL REFERENCES clearing_chip_accounts(user_id),
  deposit_id uuid NOT NULL UNIQUE REFERENCES wager_deposits(id),
  staked_raw_chips numeric(78,0) NOT NULL CHECK (staked_raw_chips > 0),
  locked_at bigint NOT NULL CHECK (locked_at > 0),
  PRIMARY KEY (match_id, user_id)
);

CREATE INDEX IF NOT EXISTS escrow_pot_entries_room_user_idx
  ON escrow_pot_entries (room_id, user_id);

CREATE OR REPLACE FUNCTION protect_escrow_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Clearing chip ledger and escrow pot entries are immutable';
END; $$;

DROP TRIGGER IF EXISTS immutable_clearing_chip_ledger ON clearing_chip_ledger;
CREATE TRIGGER immutable_clearing_chip_ledger
  BEFORE UPDATE OR DELETE ON clearing_chip_ledger
  FOR EACH ROW EXECUTE FUNCTION protect_escrow_append_only();

DROP TRIGGER IF EXISTS clearing_chip_ledger_no_truncate ON clearing_chip_ledger;
CREATE TRIGGER clearing_chip_ledger_no_truncate
  BEFORE TRUNCATE ON clearing_chip_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION protect_escrow_append_only();

DROP TRIGGER IF EXISTS immutable_escrow_pot_entries ON escrow_pot_entries;
CREATE TRIGGER immutable_escrow_pot_entries
  BEFORE UPDATE OR DELETE ON escrow_pot_entries
  FOR EACH ROW EXECUTE FUNCTION protect_escrow_append_only();

DROP TRIGGER IF EXISTS escrow_pot_entries_no_truncate ON escrow_pot_entries;
CREATE TRIGGER escrow_pot_entries_no_truncate
  BEFORE TRUNCATE ON escrow_pot_entries
  FOR EACH STATEMENT EXECUTE FUNCTION protect_escrow_append_only();

CREATE OR REPLACE FUNCTION protect_escrow_pot_invariants() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.match_id <> OLD.match_id
      OR NEW.room_id <> OLD.room_id
      OR NEW.clearing_mode <> OLD.clearing_mode
      OR NEW.clearing_fee_bps <> OLD.clearing_fee_bps
      OR NEW.seat_count <> OLD.seat_count
      OR NEW.entry_stake <> OLD.entry_stake
      OR NEW.total_staked <> OLD.total_staked
      OR NEW.clearing_fee <> OLD.clearing_fee
      OR NEW.max_payout <> OLD.max_payout
      OR NEW.house_subsidy <> OLD.house_subsidy
      OR NEW.bonus_minted <> OLD.bonus_minted
      OR NEW.locked_at <> OLD.locked_at
      OR NEW.updated_at < OLD.updated_at
      OR OLD.status <> 'locked'
      OR NEW.status NOT IN ('settled', 'refunded', 'voided')
    THEN
      RAISE EXCEPTION 'Escrow pot terms and settled state are immutable';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Escrow pots cannot be deleted or truncated';
END; $$;

DROP TRIGGER IF EXISTS protect_escrow_pots_update ON escrow_pots;
CREATE TRIGGER protect_escrow_pots_update
  BEFORE UPDATE ON escrow_pots
  FOR EACH ROW EXECUTE FUNCTION protect_escrow_pot_invariants();

DROP TRIGGER IF EXISTS protect_escrow_pots_delete ON escrow_pots;
CREATE TRIGGER protect_escrow_pots_delete
  BEFORE DELETE ON escrow_pots
  FOR EACH ROW EXECUTE FUNCTION protect_escrow_pot_invariants();

DROP TRIGGER IF EXISTS protect_escrow_pots_truncate ON escrow_pots;
CREATE TRIGGER protect_escrow_pots_truncate
  BEFORE TRUNCATE ON escrow_pots
  FOR EACH STATEMENT EXECUTE FUNCTION protect_escrow_pot_invariants();
