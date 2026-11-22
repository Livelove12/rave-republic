-- The existing Better Auth user id remains the internal player id. Provider
-- subjects and mutable usernames never replace ownership keys in live games.
CREATE TABLE IF NOT EXISTS player_accounts (
 player_id text PRIMARY KEY REFERENCES "user"(id),
 username text NOT NULL UNIQUE CHECK (username = lower(username) AND username ~ '^[a-z][a-z0-9_]{2,33}$'),
 username_chosen boolean NOT NULL DEFAULT false,
 version integer NOT NULL DEFAULT 0 CHECK(version >= 0),
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended','closed')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS player_username_claims (
 username text PRIMARY KEY,
 player_id text NOT NULL REFERENCES player_accounts(player_id),
 claimed_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(username,player_id)
);
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='player_current_username_owner') THEN
  ALTER TABLE player_accounts ADD CONSTRAINT player_current_username_owner
   FOREIGN KEY(username,player_id) REFERENCES player_username_claims(username,player_id)
   DEFERRABLE INITIALLY DEFERRED;
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS player_reserved_usernames (
 username text PRIMARY KEY CHECK(username=lower(username))
);
INSERT INTO player_reserved_usernames(username) VALUES
 ('admin'),('administrator'),('root'),('support'),('help'),('moderator'),
 ('system'),('protocol'),('bank'),('treasury'),('rave'),('raverepublic'),
 ('official'),('security'),('null'),('undefined'),('deleted'),('anonymous')
 ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS player_account_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 player_id text NOT NULL REFERENCES player_accounts(player_id),
 kind text NOT NULL,
 metadata jsonb NOT NULL DEFAULT '{}',
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS player_account_events_owner ON player_account_events(player_id,created_at DESC,id);
CREATE INDEX IF NOT EXISTS player_username_search ON player_accounts(username text_pattern_ops) WHERE status='active';
CREATE TABLE IF NOT EXISTS player_request_limits (
 actor text NOT NULL, scope text NOT NULL, window_start timestamptz NOT NULL,
 count integer NOT NULL CHECK(count>0), PRIMARY KEY(actor,scope)
);
CREATE OR REPLACE FUNCTION provision_player_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE generated text;
BEGIN
 generated := 'p_' || replace(gen_random_uuid()::text,'-','');
 INSERT INTO player_accounts(player_id,username) VALUES(NEW.id,generated);
 INSERT INTO player_username_claims(username,player_id) VALUES(generated,NEW.id);
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS auth_user_player_identity ON "user";
CREATE TRIGGER auth_user_player_identity AFTER INSERT ON "user"
 FOR EACH ROW EXECUTE FUNCTION provision_player_identity();
-- Only authenticated human users are backfilled. No guest/dev/protocol/bot
-- wallet or localStorage identity is upgraded into an authenticated account.
DO $$ DECLARE u record; generated text;
BEGIN
 FOR u IN SELECT id FROM "user" WHERE NOT EXISTS(SELECT 1 FROM player_accounts p WHERE p.player_id="user".id) LOOP
  generated := 'p_' || replace(gen_random_uuid()::text,'-','');
  INSERT INTO player_accounts(player_id,username) VALUES(u.id,generated);
  INSERT INTO player_username_claims(username,player_id) VALUES(generated,u.id);
 END LOOP;
END $$;
CREATE OR REPLACE FUNCTION guard_player_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Player identity cannot be deleted'; END IF;
 IF NEW.player_id<>OLD.player_id OR NEW.created_at<>OLD.created_at THEN RAISE EXCEPTION 'Player identity is immutable'; END IF;
 IF NEW.username<>OLD.username THEN
  IF NEW.version<>OLD.version+1 THEN RAISE EXCEPTION 'Username version must advance'; END IF;
  IF NEW.username !~ '^[a-z][a-z0-9_]{2,23}$' OR NEW.username ~ '^(p_|admin_|support_|system_|rave_)'
   OR EXISTS(SELECT 1 FROM player_reserved_usernames WHERE username=NEW.username)
  THEN RAISE EXCEPTION 'Username is invalid or reserved'; END IF;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS player_identity_guard ON player_accounts;
CREATE TRIGGER player_identity_guard BEFORE UPDATE OR DELETE ON player_accounts
 FOR EACH ROW EXECUTE FUNCTION guard_player_identity();
CREATE OR REPLACE FUNCTION immutable_player_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Player history is append-only'; END $$;
DROP TRIGGER IF EXISTS username_claims_immutable ON player_username_claims;
CREATE TRIGGER username_claims_immutable BEFORE UPDATE OR DELETE ON player_username_claims FOR EACH ROW EXECUTE FUNCTION immutable_player_record();
DROP TRIGGER IF EXISTS account_events_immutable ON player_account_events;
CREATE TRIGGER account_events_immutable BEFORE UPDATE OR DELETE ON player_account_events FOR EACH ROW EXECUTE FUNCTION immutable_player_record();
-- Fail migration on ambiguous provider ownership rather than silently joining
-- two players. Provider configuration identifies the issuer in this app.
CREATE UNIQUE INDEX IF NOT EXISTS auth_provider_subject_unique ON "account"("providerId","accountId");
CREATE TABLE IF NOT EXISTS player_wallet_logins (
 player_id text PRIMARY KEY REFERENCES player_accounts(player_id),
 pubkey text NOT NULL UNIQUE,
 enabled_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS player_wallet_sessions (
 session_id text PRIMARY KEY REFERENCES "session"(id) ON DELETE CASCADE,
 player_id text NOT NULL REFERENCES player_accounts(player_id),
 pubkey text NOT NULL
);
CREATE OR REPLACE FUNCTION revoke_changed_wallet_login() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' OR NEW.pubkey IS DISTINCT FROM OLD.pubkey THEN
  DELETE FROM "session" WHERE id IN (SELECT session_id FROM player_wallet_sessions WHERE player_id=OLD.user_id);
  DELETE FROM player_wallet_logins WHERE player_id=OLD.user_id;
 END IF;
 RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END $$;
DROP TRIGGER IF EXISTS verified_wallet_login_guard ON verified_wallets;
CREATE TRIGGER verified_wallet_login_guard AFTER UPDATE OR DELETE ON verified_wallets FOR EACH ROW EXECUTE FUNCTION revoke_changed_wallet_login();
CREATE OR REPLACE FUNCTION guard_auth_account_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' THEN
  IF (NEW."userId",NEW."providerId",NEW."accountId") IS DISTINCT FROM (OLD."userId",OLD."providerId",OLD."accountId")
  THEN RAISE EXCEPTION 'Sign-in method ownership is immutable'; END IF;
 ELSE
  -- Serialize concurrent unlink requests; both cannot remove the last method.
  PERFORM player_id FROM player_accounts WHERE player_id=OLD."userId" FOR UPDATE;
  IF (SELECT count(*) FROM "account" WHERE "userId"=OLD."userId")<=1
  THEN RAISE EXCEPTION 'Cannot remove the last sign-in method'; END IF;
 END IF;
 RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END $$;
DROP TRIGGER IF EXISTS auth_method_owner_guard ON "account";
CREATE TRIGGER auth_method_owner_guard BEFORE UPDATE OR DELETE ON "account" FOR EACH ROW EXECUTE FUNCTION guard_auth_account_owner();
CREATE TABLE IF NOT EXISTS player_auth_challenges (
 id uuid PRIMARY KEY, purpose text NOT NULL CHECK(purpose IN ('wallet-login','provider-link')),
 player_id text REFERENCES player_accounts(player_id),
 binding_hash text NOT NULL, pubkey text, provider text,
 message text, issued_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, used_at timestamptz,
 CHECK(expires_at>issued_at)
);
CREATE INDEX IF NOT EXISTS player_auth_challenge_binding ON player_auth_challenges(binding_hash,purpose,issued_at DESC);
-- Better Auth database-backed rate limiting (same adapter/table naming).
CREATE TABLE IF NOT EXISTS "rateLimit" (
 id text PRIMARY KEY,
 key text NOT NULL UNIQUE,
 count integer NOT NULL,
 "lastRequest" bigint NOT NULL
);
