-- Account architecture security hardening (idempotent).
-- Enforces DB-level immutability (including TRUNCATE/DELETE), audit metadata
-- hygiene, username impersonation guards, and active-account transfer checks.

-- 1. Reject sensitive credential/PII keys in player_account_events metadata.
CREATE OR REPLACE FUNCTION guard_player_audit_metadata() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text;
BEGIN
  IF NEW.metadata IS NULL OR jsonb_typeof(NEW.metadata) <> 'object' THEN
    RAISE EXCEPTION 'Audit metadata must be a JSON object';
  END IF;
  FOR k IN SELECT key FROM jsonb_object_keys(NEW.metadata) AS key LOOP
    IF lower(k) ~ '(password|secret|token|private|seed|mnemonic|email|cookie|authorization|apikey|api_key|bearer|key_hash)' THEN
      RAISE EXCEPTION 'Sensitive material is forbidden in audit metadata';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS player_account_events_metadata_guard ON player_account_events;
CREATE TRIGGER player_account_events_metadata_guard BEFORE INSERT ON player_account_events
  FOR EACH ROW EXECUTE FUNCTION guard_player_audit_metadata();

-- 2. Close TRUNCATE bypasses on append-only and identity tables, and guard wallet deletes.
DO $$ DECLARE tbl text; BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'player_accounts',
    'player_username_claims',
    'player_account_events',
    'player_embedded_wallets',
    'player_embedded_wallet_events',
    'wallets'
  ] LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', tbl || '_no_truncate', tbl);
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION immutable_player_record()',
        tbl || '_no_truncate', tbl
      );
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION guard_wallet_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Player wallets cannot be deleted';
END $$;

DROP TRIGGER IF EXISTS wallets_no_delete ON wallets;
CREATE TRIGGER wallets_no_delete BEFORE DELETE ON wallets
  FOR EACH ROW EXECUTE FUNCTION guard_wallet_delete();

-- 3. Expand reserved usernames and harden guard_player_identity against impersonation.
INSERT INTO player_reserved_usernames(username) VALUES
  ('staff'),('dev'),('bot'),('owner'),('founder'),('ceo'),
  ('helpdesk'),('billing'),('wallet'),('escrow'),('house'),('dealer')
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION guard_player_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Player identity cannot be deleted'; END IF;
  IF NEW.player_id <> OLD.player_id OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'Player identity is immutable';
  END IF;
  IF NEW.username <> OLD.username THEN
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'Username version must advance';
    END IF;
    IF NEW.username !~ '^[a-z][a-z0-9_]{2,23}$'
       OR NEW.username ~ '__'
       OR NEW.username ~ '_$'
       OR NEW.username ~ '^(p_|admin_|support_|system_|rave_|raverepublic_|moderator_|official_|security_|treasury_|bank_|staff_|bot_|dev_)'
       OR NEW.username ~ '_(admin|support|official|moderator|staff|security|system|treasury|bank|bot)$'
       OR EXISTS(SELECT 1 FROM player_reserved_usernames WHERE username = NEW.username)
    THEN
      RAISE EXCEPTION 'Username is invalid or reserved';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- 4. Harden transfer_game_points: enforce active accounts & block protocol/bot transfers under lock.
CREATE OR REPLACE FUNCTION transfer_game_points(
  p_sender text, p_recipient text, p_amount integer, p_key text, p_description text,
  p_game text DEFAULT NULL, p_room text DEFAULT NULL, p_match text DEFAULT NULL, p_event text DEFAULT NULL
) RETURNS game_point_transfers LANGUAGE plpgsql AS $$
DECLARE
  t game_point_transfers;
  locked_count integer;
  inactive_count integer;
  v_prev_write text;
BEGIN
  IF p_sender IS NULL OR p_recipient IS NULL OR p_sender = p_recipient OR p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Invalid game point transfer';
  END IF;
  IF p_sender IN ('protocol', 'dev-user') OR p_recipient IN ('protocol', 'dev-user')
     OR p_sender LIKE 'bot-%' OR p_recipient LIKE 'bot-%' THEN
    RAISE EXCEPTION 'Invalid game point transfer';
  END IF;
  -- Match gameplay's deterministic wallet-first ordering.
  PERFORM 1 FROM wallets WHERE user_id IN (p_sender, p_recipient) ORDER BY user_id COLLATE "C" FOR UPDATE;
  GET DIAGNOSTICS locked_count = ROW_COUNT;
  IF locked_count <> 2 THEN RAISE EXCEPTION 'Unknown game point account'; END IF;
  IF to_regclass('public.player_accounts') IS NOT NULL THEN
    SELECT count(*) INTO inactive_count
      FROM player_accounts
     WHERE player_id IN (p_sender, p_recipient)
       AND status <> 'active';
    IF inactive_count > 0 THEN
      RAISE EXCEPTION 'Player account is unavailable';
    END IF;
  END IF;
  SELECT * INTO t FROM game_point_transfers WHERE sender_id = p_sender AND idempotency_key = btrim(p_key);
  IF FOUND THEN
    IF row(t.recipient_id, t.amount, t.description, t.game_id, t.room_id, t.match_id, t.event_id)
       IS DISTINCT FROM row(p_recipient, p_amount, btrim(p_description), p_game, p_room, p_match, p_event) THEN
      RAISE EXCEPTION 'Game point idempotency conflict';
    END IF;
    RETURN t;
  END IF;
  -- Preserve existing collateral locks; provenance does not determine spendability.
  IF (SELECT gc_balance - locked_collateral FROM wallets WHERE user_id = p_sender) < p_amount THEN
    RAISE EXCEPTION 'Insufficient game points';
  END IF;
  v_prev_write := current_setting('rave.game_point_write', true);
  PERFORM set_config('rave.game_point_write', 'on', true);
  BEGIN
    INSERT INTO game_point_transfers(sender_id, recipient_id, amount, idempotency_key, description, game_id, room_id, match_id, event_id)
      VALUES(p_sender, p_recipient, p_amount, btrim(p_key), btrim(p_description), p_game, p_room, p_match, p_event)
      RETURNING * INTO t;
    PERFORM append_game_point_entry(p_sender, 'debit', -p_amount, t.description, 'internal_transfer',
      'transfer:' || t.id || ':out', p_room, p_match, p_event, jsonb_build_object('_gp_transfer_id', t.id));
    PERFORM append_game_point_entry(p_recipient, 'credit', p_amount, t.description, 'internal_transfer',
      'transfer:' || t.id || ':in', p_room, p_match, p_event, jsonb_build_object('_gp_transfer_id', t.id));
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('rave.game_point_write', coalesce(v_prev_write, ''), true);
    RAISE;
  END;
  PERFORM set_config('rave.game_point_write', coalesce(v_prev_write, ''), true);
  RETURN t;
END $$;
