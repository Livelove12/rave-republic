-- Embedded wallets may be provisioned by Privy, Openfort or Turnkey.
-- Provider identity stays bound once an address exists; before that, the
-- durable intent may be re-pointed at whichever provider won the lease.
-- No private keys, recovery shares, tokens or email addresses belong here.
ALTER TABLE player_embedded_wallets DROP CONSTRAINT IF EXISTS player_embedded_wallets_provider_check;
ALTER TABLE player_embedded_wallets ADD CONSTRAINT player_embedded_wallets_provider_check CHECK (provider IN ('privy','openfort','turnkey'));

CREATE OR REPLACE FUNCTION guard_embedded_wallet_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Game wallet identity cannot be deleted'; END IF;
 IF NEW.player_id<>OLD.player_id OR NEW.created_at<>OLD.created_at
    OR (OLD.address IS NOT NULL AND (NEW.provider IS DISTINCT FROM OLD.provider
      OR NEW.address IS DISTINCT FROM OLD.address
      OR NEW.provider_app_id IS DISTINCT FROM OLD.provider_app_id
      OR NEW.provider_user_id IS DISTINCT FROM OLD.provider_user_id
      OR NEW.provider_wallet_id IS DISTINCT FROM OLD.provider_wallet_id))
 THEN RAISE EXCEPTION 'Game wallet identity is immutable'; END IF;
 IF OLD.status='revoked' AND NEW.status<>'revoked' THEN RAISE EXCEPTION 'Game wallet is revoked'; END IF;
 RETURN NEW;
END $$;
