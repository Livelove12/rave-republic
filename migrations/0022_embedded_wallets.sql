-- Game identity, provider wallet, external connections and GC stay separate.
-- Every real player gets a durable provisioning intent, including old accounts.
-- No private keys, recovery shares, tokens or email addresses belong here.
CREATE TABLE IF NOT EXISTS player_embedded_wallets (
 player_id text PRIMARY KEY REFERENCES player_accounts(player_id),
 provider text NOT NULL DEFAULT 'privy' CHECK (provider='privy'),
 provider_app_id text,
 provider_user_id text UNIQUE,
 provider_wallet_id text UNIQUE,
 address text UNIQUE CHECK (address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','provisioning','ready','retry','revoked')),
 lease_id text,
 retry_at timestamptz,
 error_code text CHECK (error_code IN ('provider_unavailable','ownership_conflict')),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((provider_app_id IS NULL AND provider_user_id IS NULL AND provider_wallet_id IS NULL AND address IS NULL)
    OR (provider_app_id IS NOT NULL AND provider_user_id IS NOT NULL AND provider_wallet_id IS NOT NULL AND address IS NOT NULL)),
 CHECK (status NOT IN ('ready','revoked') OR address IS NOT NULL)
);

CREATE OR REPLACE FUNCTION queue_player_embedded_wallet() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO player_embedded_wallets(player_id) VALUES(NEW.player_id) ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS queue_embedded_wallet ON player_accounts;
CREATE TRIGGER queue_embedded_wallet AFTER INSERT ON player_accounts
 FOR EACH ROW EXECUTE FUNCTION queue_player_embedded_wallet();
INSERT INTO player_embedded_wallets(player_id) SELECT player_id FROM player_accounts ON CONFLICT DO NOTHING;

-- Prevent rebinding to a different wallet during login, recovery or username changes.
CREATE OR REPLACE FUNCTION guard_embedded_wallet_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Game wallet identity cannot be deleted'; END IF;
 IF NEW.player_id<>OLD.player_id OR NEW.provider<>OLD.provider OR NEW.created_at<>OLD.created_at
    OR (OLD.address IS NOT NULL AND (NEW.address IS DISTINCT FROM OLD.address
      OR NEW.provider_app_id IS DISTINCT FROM OLD.provider_app_id
      OR NEW.provider_user_id IS DISTINCT FROM OLD.provider_user_id
      OR NEW.provider_wallet_id IS DISTINCT FROM OLD.provider_wallet_id))
 THEN RAISE EXCEPTION 'Game wallet identity is immutable'; END IF;
 IF OLD.status='revoked' AND NEW.status<>'revoked' THEN RAISE EXCEPTION 'Game wallet is revoked'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS embedded_wallet_identity_guard ON player_embedded_wallets;
CREATE TRIGGER embedded_wallet_identity_guard BEFORE UPDATE OR DELETE ON player_embedded_wallets
 FOR EACH ROW EXECUTE FUNCTION guard_embedded_wallet_identity();

CREATE TABLE IF NOT EXISTS player_embedded_wallet_events (
 id bigserial PRIMARY KEY,
 player_id text NOT NULL REFERENCES player_accounts(player_id),
 kind text NOT NULL CHECK (kind IN ('provisioned','revoked')),
 created_at timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS embedded_wallet_events_immutable ON player_embedded_wallet_events;
CREATE TRIGGER embedded_wallet_events_immutable BEFORE UPDATE OR DELETE ON player_embedded_wallet_events
 FOR EACH ROW EXECUTE FUNCTION immutable_player_record();

-- Prevent an embedded address being used as an external wager/sign-in wallet.
-- Cross-table collision checks are repeated at application boundaries. A shared
-- advisory lock serializes INSERT/UPDATE checks under the app's READ COMMITTED transactions.
CREATE OR REPLACE FUNCTION guard_game_external_wallet_separation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE candidate text;
BEGIN
 IF TG_TABLE_NAME='player_embedded_wallets' THEN
  candidate:=NEW.address;
 ELSE
  candidate:=NEW.pubkey;
 END IF;
 IF candidate IS NULL THEN RETURN NEW; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('wallet-address:' || candidate)::bigint);
 IF TG_TABLE_NAME='player_embedded_wallets' THEN
  IF EXISTS(SELECT 1 FROM verified_wallets WHERE pubkey=candidate) THEN
   RAISE EXCEPTION 'Game wallets and external wallets must stay separate';
  END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM player_embedded_wallets WHERE address=candidate) THEN
   RAISE EXCEPTION 'Game wallets and external wallets must stay separate';
  END IF;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS embedded_wallet_not_external ON player_embedded_wallets;
CREATE TRIGGER embedded_wallet_not_external BEFORE INSERT OR UPDATE ON player_embedded_wallets
 FOR EACH ROW EXECUTE FUNCTION guard_game_external_wallet_separation();
DROP TRIGGER IF EXISTS external_wallet_not_embedded ON verified_wallets;
CREATE TRIGGER external_wallet_not_embedded BEFORE INSERT OR UPDATE ON verified_wallets
 FOR EACH ROW EXECUTE FUNCTION guard_game_external_wallet_separation();
