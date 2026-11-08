-- Existing authenticated rooms, verified wallets and matches remain authoritative.
CREATE TABLE IF NOT EXISTS wager_supported_tokens (
 network text NOT NULL CHECK(network IN ('devnet','mainnet-beta')),
 mint text NOT NULL, version text NOT NULL, symbol text NOT NULL,
 decimals integer NOT NULL CHECK(decimals BETWEEN 0 AND 18),
 token_program text NOT NULL,
 approved boolean NOT NULL DEFAULT false,
 PRIMARY KEY(network,mint,version)
);
CREATE UNIQUE INDEX IF NOT EXISTS wager_one_active_token_version ON wager_supported_tokens(network,mint) WHERE approved;
CREATE TABLE IF NOT EXISTS room_wager_terms (
 room_id text PRIMARY KEY REFERENCES rooms(id), network text NOT NULL,
 escrow_program text NOT NULL, entry_usd_micros numeric(78,0) NOT NULL CHECK(entry_usd_micros>0),
 version text NOT NULL, created_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS wager_entry_quotes (
 id uuid PRIMARY KEY, room_id text NOT NULL REFERENCES room_wager_terms(room_id),
 user_id text NOT NULL, wallet text NOT NULL, mint text NOT NULL, token_version text NOT NULL,
 payload jsonb NOT NULL, issued_at bigint NOT NULL, expires_at bigint NOT NULL CHECK(expires_at>issued_at)
);
CREATE INDEX IF NOT EXISTS wager_quotes_user ON wager_entry_quotes(user_id,issued_at);
CREATE TABLE IF NOT EXISTS wager_deposits (
 id uuid PRIMARY KEY REFERENCES wager_entry_quotes(id),
 room_id text NOT NULL REFERENCES room_wager_terms(room_id), user_id text NOT NULL,
 network text NOT NULL, mint text NOT NULL, symbol text NOT NULL,
 token_atoms numeric(78,0) NOT NULL CHECK(token_atoms>0), decimals integer NOT NULL,
 usd_micros numeric(78,0) NOT NULL CHECK(usd_micros>0), price jsonb NOT NULL,
 conversion_rate jsonb NOT NULL, signature text NOT NULL, slot bigint NOT NULL,
 accepted_at bigint NOT NULL, receipt jsonb NOT NULL,
 UNIQUE(network,signature), UNIQUE(room_id,user_id)
);
CREATE TABLE IF NOT EXISTS wager_refund_intents (
 deposit_id uuid PRIMARY KEY REFERENCES wager_deposits(id),
 room_id text NOT NULL REFERENCES rooms(id), created_at bigint NOT NULL,
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','dispatching','submitted','confirmed','failed')),
 signature text UNIQUE
);
CREATE TABLE IF NOT EXISTS wager_settlement_intents (
 match_id text PRIMARY KEY REFERENCES matches(id), room_id text NOT NULL REFERENCES room_wager_terms(room_id),
 status text NOT NULL DEFAULT 'awaiting-verifier' CHECK(status IN ('awaiting-verifier','verified','blocked')),
 created_at bigint NOT NULL
);
CREATE OR REPLACE FUNCTION protect_wager_records() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Wager quotes, terms and accepted deposits are immutable'; END; $$;
DROP TRIGGER IF EXISTS immutable_wager_terms ON room_wager_terms;
CREATE TRIGGER immutable_wager_terms BEFORE UPDATE OR DELETE ON room_wager_terms FOR EACH ROW EXECUTE FUNCTION protect_wager_records();
DROP TRIGGER IF EXISTS immutable_wager_quotes ON wager_entry_quotes;
CREATE TRIGGER immutable_wager_quotes BEFORE UPDATE OR DELETE ON wager_entry_quotes FOR EACH ROW EXECUTE FUNCTION protect_wager_records();
DROP TRIGGER IF EXISTS immutable_wager_deposits ON wager_deposits;
CREATE TRIGGER immutable_wager_deposits BEFORE UPDATE OR DELETE ON wager_deposits FOR EACH ROW EXECUTE FUNCTION protect_wager_records();
